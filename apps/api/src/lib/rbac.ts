import { can, type Permission } from "@bulkhead/shared";
import type { MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import { annotateAudit } from "../modules/audit/service.ts";
import type { AppEnv } from "./context.ts";
import { errors } from "./errors.ts";

/**
 * Marks guard middleware so a test can verify every route is guarded
 * (deny by default; see rbac.test.ts "every route is guarded").
 */
export const GUARD = Symbol.for("bulkhead.guard");

export type GuardInfo = { kind: "auth" } | { kind: "permission"; permission: Permission };

function markGuard<M extends MiddlewareHandler<AppEnv>>(mw: M, info: GuardInfo) {
  return Object.assign(mw, { [GUARD]: info });
}

export function isGuard(handler: unknown): handler is { [GUARD]: GuardInfo } {
  return typeof handler === "function" && GUARD in handler;
}

/** Any signed-in user, whatever their roles (e.g. GET /api/me). */
export function requireAuth() {
  return markGuard(
    createMiddleware<AppEnv>(async (c, next) => {
      if (!c.get("user")) throw errors.unauthorized();
      await next();
    }),
    { kind: "auth" },
  );
}

export interface RequirePermissionOptions {
  /**
   * Route param holding the environment ID. When set, environment-scoped grants
   * for that environment count, and a missing param is denied.
   */
  envParam?: string;
}

/**
 * Deny by default: 401 without a session, 403 unless one of the user's role
 * grants includes `permission` (see PERMISSIONS in @bulkhead/shared).
 */
export function requirePermission(permission: Permission, options: RequirePermissionOptions = {}) {
  return markGuard(
    createMiddleware<AppEnv>(async (c, next) => {
      if (!c.get("user")) throw errors.unauthorized();

      let envId: string | null = null;
      if (options.envParam) {
        envId = c.req.param(options.envParam) ?? null;
        if (!envId) throw errors.forbidden();
        annotateAudit(c, { envId });
      }

      if (!can(c.get("roles"), permission, envId)) throw errors.forbidden();
      await next();
    }),
    { kind: "permission", permission },
  );
}
