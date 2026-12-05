import type { Listener } from "../env.ts";
import type { DockerClient } from "../modules/environments/docker.ts";
import { withTimeout } from "../modules/environments/docker.ts";

/**
 * Where a browser can probably reach Rampart, for the setup link printed on
 * first run and for the names in a generated certificate. A best guess, said
 * so when it is one:
 * - BETTER_AUTH_URL, when set, is the answer;
 * - the port is the one Docker publishes the public listener on (`-p 8443:9443`
 *   prints 8443), from Rampart's own container;
 * - the host is the Docker host's name (`docker info`), or the address the
 *   port is bound to when that's a specific one; Docker Desktop's VM name
 *   doesn't resolve from the desktop, so it's localhost there;
 * - outside a container, this machine's hostname.
 */
export interface PublicAddress {
  /** scheme://host:port, no path. */
  origin: string;
  /** The host was guessed: print a hint to replace it. */
  guessed: boolean;
  /** Names for a self-signed certificate. */
  names: string[];
}

type Bindings = Record<string, { HostIp?: string | null; HostPort?: string | null }[] | null> | null | undefined;

const ALL_INTERFACES = new Set(["", "0.0.0.0", "::", "[::]"]);
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const formatHost = (h: string) => (h.includes(":") && !h.startsWith("[") ? `[${h}]` : h);

export interface PublicAddressInput {
  pinnedUrl: string | null;
  listeners: Listener[];
  /** Rampart's own container id when it runs in one. */
  selfContainerId: string | null;
  /** The local Docker endpoint's client (null when there is none). */
  docker: DockerClient | null;
  /** os.hostname(): the container id in Docker, the machine's name outside. */
  hostname: string;
}

export async function detectPublicAddress(input: PublicAddressInput): Promise<PublicAddress> {
  const base = ["localhost", "127.0.0.1", "::1"];
  if (input.pinnedUrl) {
    const url = new URL(input.pinnedUrl);
    return { origin: url.origin, guessed: false, names: [url.hostname, ...base] };
  }
  const listener = input.listeners.find((l) => l.name === "https") ?? input.listeners.find((l) => l.name === "http") ?? input.listeners[0];
  const scheme = listener?.tls ? "https" : "http";
  let port = listener?.port ?? 0;
  let host: string | null = null;
  let guessed = true;

  if (input.selfContainerId && input.docker) {
    const docker = input.docker;
    const [self, info] = await Promise.all([
      withTimeout(docker.getContainer(input.selfContainerId).inspect(), 3_000).catch(() => null) as Promise<{ HostConfig?: { PortBindings?: Bindings } } | null>,
      withTimeout(docker.info(), 3_000).catch(() => null) as Promise<{ Name?: string; OperatingSystem?: string } | null>,
    ]);
    const binding = (self?.HostConfig?.PortBindings?.[`${port}/tcp`] ?? []).find((b) => b.HostPort);
    if (binding?.HostPort) port = Number(binding.HostPort);
    const boundTo = binding?.HostIp ?? "";
    if (LOOPBACK.has(boundTo)) {
      host = "localhost";
      guessed = false;
    } else if (!ALL_INTERFACES.has(boundTo)) {
      host = boundTo;
      guessed = false;
    } else if (/docker desktop/i.test(info?.OperatingSystem ?? "")) {
      host = "localhost";
      guessed = false;
    } else if (info?.Name) {
      host = info.Name;
    }
  } else if (!input.selfContainerId && listener && LOOPBACK.has(listener.host)) {
    host = "localhost"; // development: only this machine can reach it
    guessed = false;
  } else if (!input.selfContainerId && input.hostname) {
    host = input.hostname;
  }
  host ??= "localhost";
  return {
    origin: `${scheme}://${formatHost(host)}:${port}`,
    guessed,
    names: [host, ...base, ...(input.selfContainerId ? [] : [input.hostname])],
  };
}

/** The lines printed while no admin exists. The token is in the fragment: browsers never send it, so no proxy or access log sees it. */
export function setupBanner(address: PublicAddress, token: string, opts: { selfSigned: boolean }): string[] {
  const host = new URL(address.origin).hostname;
  return [
    "",
    "[setup] No admin account exists yet. Open this link to create it:",
    "",
    `    ${address.origin}/setup#token=${token}`,
    "",
    ...(address.guessed
      ? [`[setup] ${host === "localhost" ? "Not on this machine?" : `If ${host} doesn't resolve from your browser,`} use this server's IP address or name instead.`]
      : []),
    ...(address.origin.startsWith("https:") && opts.selfSigned
      ? ["[setup] The certificate is self-signed until you add yours: your browser warns once, that's expected."]
      : []),
    `[setup] One-time setup token: ${token}`,
    "[setup] The token changes on every restart and stops working once the admin is created.",
    "",
  ];
}
