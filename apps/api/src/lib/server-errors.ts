import { randomUUID } from "node:crypto";
import { describeError, pathPattern } from "@rampart/shared";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { matchedRoutes } from "hono/route";
import type { AppEnv } from "./context.ts";

/** Sent with every response, and in the log next to a 500: quote it to find the entry. */
export const REQUEST_ID_HEADER = "x-request-id";

/** `/api/environments/:envId/stacks`: the route's pattern, never the ids or names in the address. */
function routeOf(c: Context): string {
  const named = matchedRoutes(c).filter((r) => !r.path.endsWith("*")).at(-1);
  return named?.path ?? pathPattern(c.req.path);
}

/**
 * One log entry per failed request: method, route, request id, and the error's
 * type and stack. Never the query, headers or body, nor a message that could
 * quote them (describeError).
 */
export function logServerError(c: Context<AppEnv>, error: unknown, opts: { what?: string; note?: string } = {}): void {
  if (c.get("errorLogged")) return;
  c.set("errorLogged", true);
  // One argument: a "%s" in it is printed as it is.
  console.error(`[api] ${opts.what ?? "500"} ${c.req.method} ${routeOf(c)} (request ${c.get("requestId") ?? "unknown"})\n  ${opts.note ?? describeError(error)}`);
}

/** Outermost: gives each request its id, and makes sure no 500 leaves without a log entry. */
export function serverErrors() {
  return createMiddleware<AppEnv>(async (c, next) => {
    // Always ours: one sent by the client could forge log entries or repeat another's.
    c.set("requestId", randomUUID());
    try {
      await next();
    } catch (thrown) {
      // Hono only hands Errors to onError; anything else would end as an empty, unlogged 500.
      logServerError(c, thrown);
      c.header(REQUEST_ID_HEADER, c.get("requestId"));
      throw new Error("not an Error", { cause: thrown });
    }
    c.res.headers.set(REQUEST_ID_HEADER, c.get("requestId"));
    if (c.res.status === 500) logServerError(c, null, { note: "answered without an error to show" });
  });
}
