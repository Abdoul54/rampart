/**
 * Origin checks for cookie-authenticated requests (Better Auth's CSRF check
 * and the WebSocket handshake guard).
 *
 * With BETTER_AUTH_URL set, only that origin and BETTER_AUTH_TRUSTED_ORIGINS
 * are accepted. Without it (the default: no configuration), a request's own
 * origin is accepted too: the scheme it arrived on and the Host it was sent to.
 * A cross-site page can't make a browser send its own origin to Rampart's
 * host, so this is the same-origin rule, wherever Rampart is reached from (an
 * IP, a hostname, localhost). DNS rebinding can align Host and Origin, but the
 * browser then has no session cookie for that name.
 *
 * Behind a reverse proxy (TRUST_PROXY), the right-most X-Forwarded-Proto and
 * X-Forwarded-Host (what the one proxy we trust set) say what the browser used.
 */

const HOST = /^(?:[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

const lastValue = (header: string | null | undefined) => header?.split(",").at(-1)?.trim() || null;

export function normalizeOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const origin = new URL(value).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/** The origin a request was made to, as the browser saw it; null if it can't be told. */
export function requestOrigin(request: { url: string; headers: Pick<Headers, "get"> }, trustProxy: boolean): string | null {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  let proto = url.protocol.replace(/:$/, "");
  let host = request.headers.get("host") ?? url.host;
  if (trustProxy) {
    const fwdProto = lastValue(request.headers.get("x-forwarded-proto"))?.toLowerCase();
    if (fwdProto === "http" || fwdProto === "https") proto = fwdProto;
    const fwdHost = lastValue(request.headers.get("x-forwarded-host"));
    if (fwdHost && HOST.test(fwdHost)) host = fwdHost;
  }
  if (!HOST.test(host) || (proto !== "http" && proto !== "https")) return null;
  return normalizeOrigin(`${proto}://${host}`);
}

export interface OriginPolicy {
  /** BETTER_AUTH_URL (when set) and BETTER_AUTH_TRUSTED_ORIGINS. */
  origins: readonly string[];
  /** Also accept the request's own origin (BETTER_AUTH_URL unset). */
  sameOrigin: boolean;
  trustProxy: boolean;
}

export function isAllowedOrigin(origin: string | null | undefined, request: { url: string; headers: Pick<Headers, "get"> }, policy: OriginPolicy): boolean {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  if (policy.origins.some((o) => normalizeOrigin(o) === normalized)) return true;
  return policy.sameOrigin && requestOrigin(request, policy.trustProxy) === normalized;
}
