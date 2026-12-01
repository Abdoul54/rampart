import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "./context.ts";
import { AppError } from "./errors.ts";

/**
 * Fixed-window, in-memory rate limit (Bulkhead runs as one process). Keyed by
 * user when signed in, else by client IP. Place after the permission guard so
 * anonymous callers are rejected before they consume anything.
 */
export function rateLimit(opts: {
  max: number;
  windowMs: number;
  now?: () => number;
  key?: (c: Context<AppEnv>) => string;
}) {
  const now = opts.now ?? Date.now;
  const hits = new Map<string, { windowStart: number; count: number }>();
  const keyOf =
    opts.key ?? ((c: Context<AppEnv>) => c.get("user")?.id ?? `ip:${c.get("clientIp") ?? "unknown"}`);

  return createMiddleware<AppEnv>(async (c, next) => {
    const t = now();
    if (hits.size > 10_000) {
      for (const [k, v] of hits) if (t - v.windowStart >= opts.windowMs) hits.delete(k);
    }
    const key = keyOf(c);
    const entry = hits.get(key);
    if (!entry || t - entry.windowStart >= opts.windowMs) {
      hits.set(key, { windowStart: t, count: 1 });
    } else if (entry.count >= opts.max) {
      const retryAfter = Math.ceil((entry.windowStart + opts.windowMs - t) / 1000);
      c.header("retry-after", String(Math.max(retryAfter, 1)));
      throw new AppError(429, "rate_limited", "Too many requests. Try again in a minute.");
    } else {
      entry.count += 1;
    }
    await next();
  });
}
