import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../context.ts";
import { AppError, errors } from "../errors.ts";
import { GLOBAL_SOCKET_CAP, SOCKET_CAPS, type SocketKind, type SocketRegistry } from "./registry.ts";

/**
 * Cross-site WebSocket hijacking guard. Browsers attach cookies to WebSocket
 * handshakes from any site, and the same-origin policy doesn't apply, so the
 * Origin must be one we trust. A missing Origin is refused too: every browser
 * sends one, and we have no non-browser WebSocket clients.
 */
export function requireTrustedOrigin(allowed: readonly string[]) {
  const origins = new Set(allowed.map((o) => new URL(o).origin));
  return createMiddleware<AppEnv>(async (c, next) => {
    const origin = c.req.header("origin");
    let normalized: string | null = null;
    try {
      normalized = origin ? new URL(origin).origin : null;
    } catch {
      normalized = null;
    }
    if (!normalized || !origins.has(normalized)) throw errors.forbidden("Origin not allowed");
    await next();
  });
}

/** Refuse a new socket when the user (or the whole server) is at its cap. */
export function socketCap(registry: SocketRegistry, kind: SocketKind) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const user = c.get("user");
    if (!user) throw errors.unauthorized();
    if (registry.count(user.id, kind) >= SOCKET_CAPS[kind]) {
      throw new AppError(429, "rate_limited", `Too many open ${kind} sessions (max ${SOCKET_CAPS[kind]})`);
    }
    if (registry.size >= GLOBAL_SOCKET_CAP) throw new AppError(429, "rate_limited", "Too many open sessions on this server");
    await next();
  });
}

/** Only WebSocket upgrades may reach these routes. */
export const requireUpgrade = createMiddleware<AppEnv>(async (c, next) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") throw errors.badRequest("Expected a WebSocket upgrade");
  await next();
});
