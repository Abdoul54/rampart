import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";
import type { IncomingHttpHeaders as H2Headers } from "node:http2";

/**
 * Header translation. The local endpoint speaks HTTP/1.1 (dockerode, the
 * docker CLI, compose); the tunnel carries HTTP/2; the agent speaks HTTP/1.1
 * to Docker. Connection-specific headers can't cross HTTP/2, and our own
 * `rampart-*` headers are set by this code only, never passed through.
 */

/** Set by the Rampart side on a request that takes over the connection; carries the Upgrade value. */
export const UPGRADE_HEADER = "rampart-upgrade";
/** On a takeover request: the body's length (HTTP/2 can't carry content-length there: stdin follows the body). */
export const BODY_LENGTH_HEADER = "rampart-body-length";
/** Set by the agent on its 200 when the stream now carries Docker's raw bytes (its own 101 included). */
export const RAW_HEADER = "rampart-raw";
/** Set on refusals the tunnel itself produces; its value is a {@link TunnelKind}. */
export const TUNNEL_HEADER = "x-rampart-tunnel";

/**
 * Why the tunnel answered instead of Docker. `read_only`: the agent's
 * allowlist refused it only because the agent runs read-only; `refused`:
 * no mode relays it (or it was malformed); `unreachable`: the agent can't
 * reach its Docker; `failed`: the tunnel broke mid-request.
 */
export const TUNNEL_KINDS = ["offline", "busy", "refused", "read_only", "rate", "too_large", "unreachable", "failed"] as const;
export type TunnelKind = (typeof TUNNEL_KINDS)[number];

export function isTunnelKind(value: unknown): value is TunnelKind {
  return typeof value === "string" && (TUNNEL_KINDS as readonly string[]).includes(value);
}

const CONNECTION_SPECIFIC = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "host",
  "http2-settings",
]);

const OWN = /^rampart-/;
const TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;
// Visible ASCII, space and tab; HTTP/2 refuses CR, LF and NUL already, this is belt and braces.
const VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

function named(headers: IncomingHttpHeaders): Set<string> {
  const value = headers.connection;
  if (!value) return new Set();
  return new Set(String(value).toLowerCase().split(",").map((s) => s.trim()).filter(Boolean));
}

/** HTTP/1.1 request (local client) to HTTP/2 request headers. */
export function toTunnelRequest(
  req: { method?: string | undefined; url?: string | undefined; headers: IncomingHttpHeaders },
  upgrade: string | null,
): OutgoingHttpHeaders {
  const drop = named(req.headers);
  const out: OutgoingHttpHeaders = {
    ":method": req.method ?? "GET",
    ":path": req.url ?? "/",
    ":scheme": "http",
    ":authority": "docker",
  };
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || CONNECTION_SPECIFIC.has(name) || drop.has(name) || OWN.test(name)) continue;
    out[name] = value;
  }
  if (upgrade !== null) out[UPGRADE_HEADER] = upgrade;
  return out;
}

/** HTTP/2 request headers (from Rampart) to the header lines sent to Docker. Pseudo and own headers go. */
export function toDockerHeaders(headers: H2Headers): [string, string][] {
  const out: [string, string][] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name.startsWith(":") || OWN.test(name) || CONNECTION_SPECIFIC.has(name)) continue;
    if (!TOKEN.test(name)) continue;
    for (const v of Array.isArray(value) ? value : [value]) {
      const s = String(v);
      if (VALUE.test(s)) out.push([name, s]);
    }
  }
  return out;
}

/** HTTP/1.1 response headers (Docker) to HTTP/2 response headers. */
export function toTunnelResponse(status: number, headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const drop = named(headers);
  const out: OutgoingHttpHeaders = { ":status": status };
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || CONNECTION_SPECIFIC.has(name) || drop.has(name) || OWN.test(name)) continue;
    out[name] = value;
  }
  return out;
}

/** HTTP/2 response headers to HTTP/1.1 response headers for the local client. */
export function fromTunnelResponse(headers: H2Headers): { status: number; headers: OutgoingHttpHeaders } {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name.startsWith(":") || OWN.test(name) || CONNECTION_SPECIFIC.has(name)) continue;
    out[name] = value;
  }
  return { status: Number(headers[":status"] ?? 502), headers: out };
}

/** The request line and headers of a hijacked request, as the agent writes them to Docker. */
export function serializeRequestHead(
  method: string,
  target: string,
  headers: [string, string][],
  upgrade: string,
  bodyLength: number,
): string {
  const lines = [`${method} ${target} HTTP/1.1`, "Host: docker"];
  for (const [name, value] of headers) {
    if (name !== "content-length") lines.push(`${name}: ${value}`);
  }
  if (bodyLength > 0) lines.push(`Content-Length: ${bodyLength}`);
  lines.push("Connection: Upgrade", `Upgrade: ${upgrade}`);
  return `${lines.join("\r\n")}\r\n\r\n`;
}

/** The head of an HTTP/1.1 response (the body follows), for refusing an upgrade request on the local socket. */
export function serializeResponseHead(status: number, statusText: string, headers: OutgoingHttpHeaders, body: Buffer): string {
  const lines = [`HTTP/1.1 ${status} ${statusText}`];
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name === "content-length" || name === "connection") continue;
    for (const v of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${String(v)}`);
  }
  lines.push(`content-length: ${body.length}`, "connection: close");
  return `${lines.join("\r\n")}\r\n\r\n`;
}

/** Request targets are visible ASCII only (no spaces, no controls). */
export function isPlainTarget(target: string): boolean {
  return /^\/[\x21-\x7e]*$/.test(target);
}

export function isHeaderToken(value: string): boolean {
  return TOKEN.test(value.toLowerCase());
}
