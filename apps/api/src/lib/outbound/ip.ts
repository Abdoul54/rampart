import { isIPv4, isIPv6 } from "node:net";

/**
 * IP parsing and classification for the outbound (SSRF) guard. Pure: no DNS.
 * Addresses are compared as bytes, so every textual form of one address
 * (::ffff:127.0.0.1, ::ffff:7f00:1, 0:0:0:0:0:ffff:7f00:0001) is the same.
 */

export interface Ip {
  family: 4 | 6;
  bytes: Uint8Array;
}

export interface Cidr extends Ip {
  prefix: number;
}

export function parseIp(input: string): Ip | null {
  let text = input.trim();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  // A zone id (fe80::1%eth0) doesn't change which range the address is in.
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  if (isIPv4(text)) return { family: 4, bytes: Uint8Array.from(text.split(".").map(Number)) };
  if (!isIPv6(text)) return null;
  return { family: 6, bytes: parseIpv6(text) };
}

function parseIpv6(text: string): Uint8Array {
  const bytes = new Uint8Array(16);
  let head = text;
  let tail = "";
  const gap = text.indexOf("::");
  if (gap !== -1) {
    head = text.slice(0, gap);
    tail = text.slice(gap + 2);
  }
  const groups = (part: string): number[] => {
    if (!part) return [];
    const out: number[] = [];
    for (const g of part.split(":")) {
      if (g.includes(".")) {
        const v4 = g.split(".").map(Number);
        out.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
      } else out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  const h = groups(head);
  const t = groups(tail);
  const all = gap === -1 ? h : [...h, ...new Array<number>(8 - h.length - t.length).fill(0), ...t];
  all.forEach((g, i) => {
    bytes[i * 2] = (g >> 8) & 0xff;
    bytes[i * 2 + 1] = g & 0xff;
  });
  return bytes;
}

export function parseCidr(input: string): Cidr | null {
  const [addr, bits, extra] = input.trim().split("/");
  if (extra !== undefined || !addr) return null;
  const ip = parseIp(addr);
  if (!ip) return null;
  const max = ip.family === 4 ? 32 : 128;
  const prefix = bits === undefined ? max : Number(bits);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max || (bits !== undefined && !/^\d{1,3}$/.test(bits))) return null;
  return { ...ip, prefix };
}

export function inCidr(ip: Ip, cidr: Cidr): boolean {
  if (ip.family !== cidr.family) return false;
  let bits = cidr.prefix;
  for (let i = 0; bits > 0; i++, bits -= 8) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if (((ip.bytes[i] ?? 0) & mask) !== ((cidr.bytes[i] ?? 0) & mask)) return false;
  }
  return true;
}

export function sameIp(a: Ip, b: Ip): boolean {
  const x = canonical(a);
  const y = canonical(b);
  return x.family === y.family && x.bytes.every((v, i) => v === y.bytes[i]);
}

export function formatIp(ip: Ip): string {
  if (ip.family === 4) return [...ip.bytes].join(".");
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(((ip.bytes[i] ?? 0) << 8) | (ip.bytes[i + 1] ?? 0));
  // Longest run of zero groups (at least two) becomes "::".
  let best = { start: -1, len: 0 };
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > best.len) best = { start: i, len: j - i };
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (best.len < 2) return hex.join(":");
  return `${hex.slice(0, best.start).join(":")}::${hex.slice(best.start + best.len).join(":")}`;
}

const cidrs = (list: [string, string][]) =>
  list.map(([range, label]) => {
    const cidr = parseCidr(range);
    if (!cidr) throw new Error(`bad range ${range}`);
    return { cidr, label };
  });

/** Never reachable, whatever the allowlist says. Checked first. */
const NEVER = cidrs([
  // Cloud metadata services that sit inside otherwise "private" ranges.
  ["100.100.100.200/32", "a cloud metadata address"],
  ["fd00:ec2::254/128", "a cloud metadata address"],
  ["0.0.0.0/8", "an unspecified address"],
  ["127.0.0.0/8", "a loopback address"],
  ["169.254.0.0/16", "a link-local address (cloud metadata lives here)"],
  ["192.0.0.0/24", "an IETF protocol address"],
  ["192.0.2.0/24", "a documentation address"],
  ["198.18.0.0/15", "a benchmarking address"],
  ["198.51.100.0/24", "a documentation address"],
  ["203.0.113.0/24", "a documentation address"],
  ["224.0.0.0/4", "a multicast address"],
  ["240.0.0.0/4", "a reserved address"],
  ["::/128", "an unspecified address"],
  ["::1/128", "a loopback address"],
  ["::/96", "an IPv4-compatible address"],
  ["100::/64", "a discard address"],
  ["2001::/32", "a Teredo tunnel address"],
  ["2001:2::/48", "a benchmarking address"],
  ["2001:db8::/32", "a documentation address"],
  ["3fff::/20", "a documentation address"],
  ["64:ff9b:1::/48", "a local NAT64 address"],
  ["fe80::/10", "a link-local address"],
  ["fec0::/10", "a site-local address"],
  ["ff00::/8", "a multicast address"],
]);

/** Private networks: blocked unless the admin allowlists the host. */
const PRIVATE = cidrs([
  ["10.0.0.0/8", "a private address"],
  ["172.16.0.0/12", "a private address"],
  ["192.168.0.0/16", "a private address"],
  ["100.64.0.0/10", "a shared (CGNAT) address"],
  ["fc00::/7", "a private (ULA) address"],
]);

/** IPv4 carried inside an IPv6 address: mapped, NAT64 and 6to4. */
export function embeddedIpv4(ip: Ip): Ip | null {
  if (ip.family !== 6) return null;
  const b = ip.bytes;
  const zeros = (from: number, to: number) => b.subarray(from, to).every((x) => x === 0);
  // ::ffff:a.b.c.d (mapped)
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return { family: 4, bytes: b.slice(12, 16) };
  // 64:ff9b::a.b.c.d (well-known NAT64 prefix)
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12)) return { family: 4, bytes: b.slice(12, 16) };
  // 2002:aabb:ccdd::/48 (6to4)
  if (b[0] === 0x20 && b[1] === 0x02) return { family: 4, bytes: b.slice(2, 6) };
  return null;
}

/** IPv4-mapped IPv6 back to IPv4 (what the kernel connects to). */
export function canonical(ip: Ip): Ip {
  const b = ip.bytes;
  if (ip.family === 6 && b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return { family: 4, bytes: b.slice(12, 16) };
  return ip;
}

export type IpClass = { kind: "public" } | { kind: "private"; label: string } | { kind: "never"; label: string };

export function classifyIp(ip: Ip): IpClass {
  const inner = embeddedIpv4(ip);
  if (inner) {
    const c = classifyIp(inner);
    return c.kind === "public" ? c : { ...c, label: `${c.label} (inside an IPv6 address)` };
  }
  for (const { cidr, label } of NEVER) if (inCidr(ip, cidr)) return { kind: "never", label };
  for (const { cidr, label } of PRIVATE) if (inCidr(ip, cidr)) return { kind: "private", label };
  return { kind: "public" };
}

/** Host names that are loopback or metadata by definition (never resolved). */
export function blockedHostname(host: string): string | null {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return "a loopback name";
  if (h === "metadata.google.internal" || h === "metadata" || h === "instance-data" || h.endsWith(".metadata.google.internal")) return "a cloud metadata name";
  return null;
}

/** First and last address of a CIDR. */
function rangeEnds(cidr: Cidr): [Ip, Ip] {
  const first = new Uint8Array(cidr.bytes.length);
  const last = new Uint8Array(cidr.bytes.length);
  let bits = cidr.prefix;
  for (let i = 0; i < cidr.bytes.length; i++, bits -= 8) {
    const mask = bits >= 8 ? 0xff : bits > 0 ? (0xff << (8 - bits)) & 0xff : 0;
    first[i] = (cidr.bytes[i] ?? 0) & mask;
    last[i] = first[i]! | (~mask & 0xff);
  }
  return [
    { family: cidr.family, bytes: first },
    { family: cidr.family, bytes: last },
  ];
}

/**
 * Why a private-hosts allowlist entry can't be saved, or null. The list only
 * opens private ranges: an IP or CIDR must lie wholly inside one, and names
 * that mean loopback or metadata are refused (they'd never open anyway).
 */
export function allowlistEntryProblem(entry: string): string | null {
  const cidr = parseCidr(entry);
  if (!cidr) {
    const named = blockedHostname(entry);
    return named ? `${entry} is ${named}: it can't be opened` : null;
  }
  const [first, last] = rangeEnds(cidr).map((ip) => classifyIp(ip)) as [IpClass, IpClass];
  for (const c of [first, last]) if (c.kind === "never") return `${entry} is ${c.label}: it can't be opened`;
  if (first.kind !== "private" || last.kind !== "private" || first.label !== last.label) {
    return `${entry} isn't a private range: public addresses are already allowed, and only private ranges can be opened`;
  }
  return null;
}
