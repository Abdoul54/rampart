import type { Context } from "hono";
import { proxy } from "hono/proxy";
import type { AppEnv } from "./context.ts";

/**
 * Hono owns the public port; every non-API path is forwarded to the internal
 * Next.js server (CLAUDE.md rule 8). Forwarded headers are set by us, never
 * passed through from the client.
 */
export function proxyToNext(nextInternalUrl: string) {
  return async (c: Context<AppEnv>) => {
    // fetch() can't proxy protocol upgrades. The only UI WebSocket is Next's
    // dev hot-reload socket: in development, use the Next port (3001) directly.
    if (c.req.header("upgrade")) {
      return c.text("WebSocket upgrades are not proxied to the UI server", 501);
    }

    const incoming = new URL(c.req.url);
    const target = new URL(incoming.pathname + incoming.search, nextInternalUrl);
    return proxy(target, {
      ...c.req,
      headers: {
        ...c.req.header(),
        "x-forwarded-for": c.get("clientIp") ?? undefined,
        "x-forwarded-host": c.req.header("host"),
        "x-forwarded-proto": incoming.protocol.replace(":", ""),
      },
    });
  };
}
