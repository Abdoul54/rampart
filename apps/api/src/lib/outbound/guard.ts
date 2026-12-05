import { lookup as dnsLookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import {
  blockedHostname,
  type Cidr,
  canonical,
  classifyIp,
  formatIp,
  inCidr,
  type Ip,
  parseCidr,
  parseIp,
  sameIp,
} from "./ip.ts";

/**
 * Outbound (SSRF) guard for every request Rampart makes on a user's behalf
 * (notification channels). Decides on the addresses a host name *resolves
 * to*, and the request then connects to exactly those (see http.ts), so DNS
 * can't be swapped between the check and the connection.
 *
 * In order:
 * 1. Protected targets are refused, always: every Docker endpoint Rampart
 *    talks to (DOCKER_HOST, each environment's endpoint) and Rampart's own
 *    addresses. No allowlist entry opens them.
 * 2. Loopback, link-local, metadata, multicast and reserved addresses are
 *    refused, always.
 * 3. Private ranges (RFC 1918, CGNAT, ULA) are refused unless the host name,
 *    address or a CIDR containing it is on the admin's allowlist.
 * 4. Anything else (public) is allowed.
 * A name with several addresses is refused if any of them is.
 */

export class OutboundBlockedError extends Error {
  readonly reason: string;
  constructor(target: string, reason: string) {
    super(`Blocked: ${target} is ${reason}`);
    this.name = "OutboundBlockedError";
    this.reason = reason;
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
  /** A private address opened by the allowlist (plain SMTP is only allowed to these). */
  allowlisted: boolean;
}

/** Something Rampart must never be made to talk to. `port: null` covers every port. */
export interface ProtectedTarget {
  /** Host name or IP as configured. */
  host: string;
  port: number | null;
  /** "the Docker endpoint of environment "local"", "Rampart's own address" */
  label: string;
}

export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;

const defaultResolver: Resolver = (host) => dnsLookup(host, { all: true, verbatim: true });

const DNS_CACHE_MS = 30_000;

export interface OutboundGuardDeps {
  /** Admin allowlist entries: host names, IPs, CIDRs. */
  allowlist: () => readonly string[];
  /** Docker endpoints and self addresses, read on every check (environments change). */
  protectedTargets: () => readonly ProtectedTarget[];
  resolve?: Resolver;
  now?: () => number;
  /**
   * Tests only: addresses to let through (a mock server on loopback). Never
   * set in production wiring.
   */
  testAllow?: (address: string, port: number) => boolean;
}

export class OutboundGuard {
  readonly #deps: OutboundGuardDeps;
  readonly #resolve: Resolver;
  readonly #now: () => number;
  readonly #cache = new Map<string, { at: number; ips: Ip[] }>();

  constructor(deps: OutboundGuardDeps) {
    this.#deps = deps;
    this.#resolve = deps.resolve ?? defaultResolver;
    this.#now = deps.now ?? Date.now;
  }

  /**
   * Resolve `host` and check every address for `port`. Returns the addresses
   * to connect to; throws OutboundBlockedError (or a DNS error).
   */
  async resolve(rawHost: string, port: number): Promise<ResolvedAddress[]> {
    const host = rawHost.replace(/^\[(.*)\]$/, "$1").toLowerCase();
    const named = blockedHostname(host);
    if (named) throw new OutboundBlockedError(host, named);
    const protectedHit = await this.#protectedByName(host, port);
    if (protectedHit) throw new OutboundBlockedError(display(host, port), protectedHit);

    const literal = parseIp(host);
    let ips: Ip[];
    if (literal) ips = [literal];
    else {
      const answers = await this.#resolve(host);
      ips = answers.map((a) => parseIp(a.address)).filter((ip): ip is Ip => ip !== null);
      if (!ips.length) throw Object.assign(new Error(`${host} has no address`), { code: "ENOTFOUND" });
    }
    const out: ResolvedAddress[] = [];
    for (const ip of ips) out.push(await this.#check(host, literal !== null, ip, port));
    return out;
  }

  async #check(host: string, isLiteral: boolean, raw: Ip, port: number): Promise<ResolvedAddress> {
    const ip = canonical(raw);
    const address = formatIp(ip);
    const target = isLiteral ? display(address, port) : `${display(host, port)} (${address})`;
    const resolved = { address, family: ip.family } as const;
    if (this.#deps.testAllow?.(address, port)) return { ...resolved, allowlisted: true };

    const protectedHit = await this.#protectedByAddress(ip, port);
    if (protectedHit) throw new OutboundBlockedError(target, protectedHit);

    const cls = classifyIp(ip);
    if (cls.kind === "never") throw new OutboundBlockedError(target, cls.label);
    if (cls.kind === "private") {
      if (this.#allowlisted(host, ip)) return { ...resolved, allowlisted: true };
      throw new OutboundBlockedError(target, `${cls.label}: add it to the private hosts allowlist in Settings → Notifications to allow it`);
    }
    return { ...resolved, allowlisted: false };
  }

  #allowlisted(host: string, ip: Ip): boolean {
    for (const entry of this.#deps.allowlist()) {
      const e = entry.trim().toLowerCase();
      const cidr: Cidr | null = parseCidr(e);
      if (cidr) {
        if (inCidr(canonical(ip), cidr)) return true;
      } else if (e.replace(/\.$/, "") === host.replace(/\.$/, "")) return true;
    }
    return false;
  }

  async #protectedByName(host: string, port: number): Promise<string | null> {
    for (const t of this.#deps.protectedTargets()) {
      if ((t.port === null || t.port === port) && t.host.toLowerCase().replace(/^\[(.*)\]$/, "$1") === host) return t.label;
    }
    return null;
  }

  async #protectedByAddress(ip: Ip, port: number): Promise<string | null> {
    for (const t of this.#deps.protectedTargets()) {
      if (t.port !== null && t.port !== port) continue;
      for (const other of await this.#addressesOf(t.host)) if (sameIp(ip, other)) return t.label;
    }
    return null;
  }

  /** A protected target's addresses (cached briefly; a failed lookup protects by name only). */
  async #addressesOf(host: string): Promise<Ip[]> {
    const bare = host.replace(/^\[(.*)\]$/, "$1");
    const literal = parseIp(bare);
    if (literal) return [literal];
    const hit = this.#cache.get(bare);
    if (hit && this.#now() - hit.at < DNS_CACHE_MS) return hit.ips;
    let ips: Ip[] = [];
    try {
      ips = (await this.#resolve(bare)).map((a) => parseIp(a.address)).filter((ip): ip is Ip => ip !== null);
    } catch {
      // Unresolvable now: still refused by name.
    }
    this.#cache.set(bare, { at: this.#now(), ips });
    return ips;
  }

  /** Human list of what's always refused, for Settings → Notifications. */
  describeProtected(): string[] {
    return [...new Set(this.#deps.protectedTargets().map((t) => `${t.port === null ? t.host : display(t.host, t.port)}: ${t.label}`))];
  }
}

function display(host: string, port: number): string {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** A Docker endpoint (tcp://host:port, http(s)://, ssh://) as a protected target. unix:// sockets aren't network targets. */
export function dockerEndpointTargets(endpoint: string, label: string): ProtectedTarget[] {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return [];
  }
  if (url.protocol === "unix:" || url.protocol === "npipe:") return [];
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (!host) return [];
  if (url.port) return [{ host, port: Number(url.port), label }];
  const defaults: Record<string, number[]> = { "tcp:": [2375, 2376], "http:": [80, 2375], "https:": [443, 2376], "ssh:": [22] };
  return (defaults[url.protocol] ?? [2375, 2376]).map((port) => ({ host, port, label }));
}

/**
 * Rampart's own addresses. In a container: every interface address, all
 * ports (nothing else lives there). Outside one: this machine's addresses on
 * the ports Rampart listens on (other services on the machine are someone
 * else's to allowlist).
 */
export function selfTargets(opts: { inContainer: boolean; ports: number[]; interfaces?: ReturnType<typeof networkInterfaces> }): ProtectedTarget[] {
  const out: ProtectedTarget[] = [];
  const label = "one of Rampart's own addresses";
  for (const list of Object.values(opts.interfaces ?? networkInterfaces())) {
    for (const nic of list ?? []) {
      const address = nic.address.split("%")[0] ?? nic.address;
      if (opts.inContainer) out.push({ host: address, port: null, label });
      else for (const port of opts.ports) out.push({ host: address, port, label });
    }
  }
  return out;
}
