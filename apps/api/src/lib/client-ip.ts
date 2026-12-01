import { isIP } from "node:net";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";

/**
 * Header the API sets itself (after stripping any client-sent copy) so Better
 * Auth's rate limiter keys on the same trusted IP that the audit log records.
 */
export const CLIENT_IP_HEADER = "x-bulkhead-client-ip";

export type ClientIpResolver = (c: Context) => string | null;

function normalize(address: string | undefined | null): string | null {
  if (!address) return null;
  const trimmed = address.trim();
  // IPv4-mapped IPv6 (::ffff:1.2.3.4) -> 1.2.3.4
  const unmapped = trimmed.startsWith("::ffff:") && isIP(trimmed.slice(7)) === 4 ? trimmed.slice(7) : trimmed;
  return isIP(unmapped) ? unmapped : null;
}

/**
 * Socket address by default. With `trustProxy`, the right-most X-Forwarded-For
 * entry: the one appended by the single reverse proxy we trust. Left-most
 * entries are client-controlled and are never used.
 */
export function createClientIpResolver(trustProxy: boolean): ClientIpResolver {
  return (c) => {
    if (trustProxy) {
      const forwarded = c.req.header("x-forwarded-for")?.split(",").at(-1);
      const ip = normalize(forwarded);
      if (ip) return ip;
    }
    try {
      return normalize(getConnInfo(c).remote.address);
    } catch {
      // No socket (e.g. app.request() in tests).
      return null;
    }
  };
}
