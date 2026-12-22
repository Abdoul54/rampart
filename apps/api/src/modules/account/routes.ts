import { and, type Db, eq, schema } from "@rampart/db";
import { changePasswordSchema, NO_TWO_FACTOR, userNoticeSchema } from "@rampart/shared";
import { Hono } from "hono";
import { z } from "zod";
import type { Auth } from "../../lib/auth.ts";
import type { AppEnv } from "../../lib/context.ts";
import { errors } from "../../lib/errors.ts";
import { rateLimit } from "../../lib/rate-limit.ts";
import { requireAuth } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import type { UsersService } from "../users/service.ts";
import type { UserNotices } from "./notices.ts";

const me = (c: { get(key: "user"): { id: string } | null }) => {
  const user = c.get("user");
  if (!user) throw errors.unauthorized();
  return user.id;
};

/**
 * Self-service for every signed-in user: own sessions, password and one-time notes. Sessions
 * stay reachable while blocked on 2FA enrolment (to sign out elsewhere).
 */
export function accountRoutes(deps: {
  db: Db;
  auth: Auth;
  users: UsersService;
  notices: UserNotices;
  passwordLimit?: { max: number; windowMs: number; now?: () => number };
  now?: () => Date;
}) {
  const now = deps.now ?? (() => new Date());
  return new Hono<AppEnv>()
    .get("/sessions", requireAuth({ allowWithoutTwoFactor: true }), (c) =>
      c.json({ sessions: deps.users.sessions(me(c), c.get("session")?.id ?? null) }),
    )
    .delete("/sessions", auditAction("account.sessions_revoke"), requireAuth({ allowWithoutTwoFactor: true }), (c) => {
      const userId = me(c);
      const revoked = deps.users.revokeSessions(userId, c.get("session")?.id ?? null);
      annotateAudit(c, { targetType: "user", targetRef: userId, metadata: { revoked, scope: "others" } });
      return c.json({ revoked });
    })
    .delete("/sessions/:sessionId", auditAction("account.session_revoke"), requireAuth({ allowWithoutTwoFactor: true }), (c) => {
      const userId = me(c);
      annotateAudit(c, { targetType: "user", targetRef: userId, metadata: { sessionId: c.req.param("sessionId") } });
      deps.users.revokeSession(userId, c.req.param("sessionId"));
      return c.json({ revoked: 1 });
    })
    .post("/notices/:notice/dismiss", auditAction("account.notice_dismiss"), requireAuth(), validate("param", z.object({ notice: userNoticeSchema })), (c) => {
      const userId = me(c);
      const { notice } = c.req.valid("param");
      annotateAudit(c, { targetType: "user", targetRef: userId, metadata: { notice } });
      deps.notices.dismiss(userId, notice);
      return c.json({ notices: deps.notices.open(userId, c.get("roles"), c.get("twoFactor") ?? NO_TWO_FACTOR) });
    })
    .post(
      "/password",
      auditAction("account.password_change"),
      requireAuth(),
      rateLimit(deps.passwordLimit ?? { max: 5, windowMs: 60_000 }),
      validate("json", changePasswordSchema),
      async (c) => {
        const userId = me(c);
        annotateAudit(c, { targetType: "user", targetRef: userId });
        const { currentPassword, newPassword } = c.req.valid("json");
        const account = deps.db
          .select({ id: schema.accounts.id, password: schema.accounts.password })
          .from(schema.accounts)
          .where(and(eq(schema.accounts.userId, userId), eq(schema.accounts.providerId, "credential")))
          .get();
        const ctx = await deps.auth.$context;
        if (!account?.password || !(await ctx.password.verify({ hash: account.password, password: currentPassword }))) {
          annotateAudit(c, { metadata: { reason: "wrong_current_password" } });
          throw errors.badRequest("Your current password is not correct");
        }
        const hash = await ctx.password.hash(newPassword);
        const at = now();
        deps.db.update(schema.accounts).set({ password: hash, updatedAt: at }).where(eq(schema.accounts.id, account.id)).run();
        // A new password signs out every other device.
        const revoked = deps.users.revokeSessions(userId, c.get("session")?.id ?? null);
        annotateAudit(c, { metadata: { otherSessionsRevoked: revoked } });
        return c.json({ otherSessionsRevoked: revoked });
      },
    );
}
