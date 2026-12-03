import { type Db, eq, schema } from "@bulkhead/db";
import type { RoleAssignment } from "@bulkhead/shared";
import { createMiddleware } from "hono/factory";
import type { UserAccess } from "../modules/users/access.ts";
import type { Auth } from "./auth.ts";
import type { AppEnv } from "./context.ts";

export function loadRoleAssignments(db: Db, userId: string): RoleAssignment[] {
  return db
    .select({ role: schema.userRoles.roleId, environmentId: schema.userRoles.environmentId })
    .from(schema.userRoles)
    .where(eq(schema.userRoles.userId, userId))
    .all();
}

/**
 * Resolves the session (if any) and the user's role grants once per request.
 * Never rejects: authorization is requireAuth/requirePermission's job.
 */
export function sessionMiddleware(deps: { auth: Auth; db: Db; access: UserAccess }) {
  return createMiddleware<AppEnv>(async (c, next) => {
    c.set("user", null);
    c.set("session", null);
    c.set("roles", []);
    c.set("twoFactor", null);

    const isAuthRoute = c.req.path.startsWith("/api/auth/");
    // Better Auth resolves its own session on GET auth routes.
    if (isAuthRoute && c.req.method === "GET") return next();

    const result = await deps.auth.api.getSession({
      headers: c.req.raw.headers,
      // On auth routes Better Auth owns the cookies (e.g. sign-out clears them):
      // don't refresh here or we could re-set a cookie it just cleared.
      query: isAuthRoute ? { disableRefresh: true } : {},
      returnHeaders: true,
    });

    if (result.response) {
      const { user, session } = result.response;
      const roles = loadRoleAssignments(deps.db, user.id);
      // Disabled (or vanished) users have no session, whatever the cookie says.
      const access = deps.access.resolve(user.id, roles);
      if (access) {
        c.set("user", { id: user.id, name: user.name, email: user.email });
        c.set("session", { id: session.id, expiresAt: session.expiresAt });
        c.set("roles", roles);
        c.set("twoFactor", access.twoFactor);
        deps.access.touch(session.id, user.id);
      }
    }

    await next();

    // Sliding sessions: forward a refreshed session cookie, if Better Auth issued one.
    if (!isAuthRoute) {
      for (const cookie of result.headers?.getSetCookie() ?? []) {
        c.header("set-cookie", cookie, { append: true });
      }
    }
  });
}
