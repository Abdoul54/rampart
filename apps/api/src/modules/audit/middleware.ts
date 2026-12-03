import type { Db } from "@bulkhead/db";
import { createMiddleware } from "hono/factory";
import { routePath } from "hono/route";
import type { AppEnv } from "../../lib/context.ts";
import type { UnauthenticatedAuditLimiter } from "./limiter.ts";
import { annotateAudit, writeAudit } from "./service.ts";

export const MUTATING_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Names the audit action for a route. Put it first in the chain so the name
 * is set even when validation or a guard rejects the request.
 */
export function auditAction(action: string) {
  return createMiddleware<AppEnv>(async (c, next) => {
    annotateAudit(c, { action });
    await next();
  });
}

/** Like auditAction, for a read that must be audited too (e.g. an export). */
export function auditRead(action: string) {
  return createMiddleware<AppEnv>(async (c, next) => {
    annotateAudit(c, { action, record: true });
    await next();
  });
}

/**
 * Records every mutating request after it completes, whatever the outcome
 * (CLAUDE.md rule 1). Register it before auth/permission middleware so denied
 * requests are recorded too.
 *
 * - The request body is never stored. Handlers add safe details via annotateAudit().
 * - Unauthenticated failures are capped per source IP (see limiter.ts).
 * - A failed audit write is logged loudly but does not change the response:
 *   the mutation has already happened by then.
 */
export function auditMiddleware(deps: {
  db: Db;
  limiter: UnauthenticatedAuditLimiter;
  now?: () => Date;
}) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const mutating = MUTATING_METHODS.has(c.req.method);
    await next();
    // Reads are only recorded when a route opts in (auditRead).
    if (!mutating && !c.get("audit")?.record) return;

    const status = c.res.status;
    const annotation = c.get("audit") ?? {};
    const userId =
      annotation.userId !== undefined ? annotation.userId : (c.get("user")?.id ?? null);
    const ip = c.get("clientIp");
    const outcome = status < 400 ? "success" : "failure";

    let suppressed = 0;
    if (!userId && outcome === "failure" && !annotation.bypassFailureCap) {
      const decision = deps.limiter.check(ip);
      if (!decision.record) return;
      suppressed = decision.suppressed;
    }

    // Route pattern (e.g. "POST /api/setup") keeps actions low-cardinality;
    // wildcard mounts (Better Auth, 404s) fall back to the concrete path.
    const pattern = routePath(c, -1);
    const action =
      annotation.action ??
      `${c.req.method} ${pattern && !pattern.endsWith("*") ? pattern : c.req.path}`;

    try {
      writeAudit(
        deps.db,
        {
          action,
          userId,
          targetType: annotation.targetType ?? null,
          targetRef: annotation.targetRef ?? null,
          envId: annotation.envId ?? null,
          ip,
          metadata: {
            ...annotation.metadata,
            // System fields last so handler metadata cannot overwrite them.
            method: c.req.method,
            path: c.req.path,
            status,
            outcome,
            ...(suppressed > 0 ? { suppressedSinceLastRow: suppressed } : {}),
          },
        },
        deps.now?.(),
      );
    } catch (error) {
      // `action` can contain the request path: keep it out of the format string.
      console.error(
        "[audit] FAILED to write audit row for %s (status %d)",
        JSON.stringify(action),
        status,
        error,
      );
    }
  });
}
