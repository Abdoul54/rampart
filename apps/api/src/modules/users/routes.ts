import { randomUUID } from "node:crypto";
import { acceptLinkSchema, bulkDisableUsersSchema, confirmUserSchema, grantInputSchema, inviteUserSchema, linkTokenSchema, updateGrantSchema } from "@rampart/shared";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../lib/context.ts";
import { errors } from "../../lib/errors.ts";
import { rateLimit } from "../../lib/rate-limit.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import type { UsersService } from "./service.ts";

const actorOf = (c: { get(key: "user"): { id: string } | null }) => {
  const user = c.get("user");
  if (!user) throw errors.unauthorized();
  return { id: user.id };
};

/** Admin user management (users:read / users:manage, global grants only). */
export function userRoutes(deps: { users: UsersService }) {
  const { users } = deps;
  return new Hono<AppEnv>()
    .get("/", requirePermission("users:read"), (c) => c.json({ users: users.list() }))
    .post("/", auditAction("users.invite"), requirePermission("users:manage"), validate("json", inviteUserSchema), (c) => {
      const input = c.req.valid("json");
      const { user, link } = users.invite(actorOf(c), input);
      annotateAudit(c, {
        targetType: "user",
        targetRef: user.id,
        metadata: { email: user.email, grants: input.grants, expiresAt: link.expiresAt },
      });
      return c.json({ user, link }, 201);
    })
    .post("/bulk-disable", auditAction("users.bulk_disable"), requirePermission("users:manage"), validate("json", bulkDisableUsersSchema), (c) => {
      const { items } = c.req.valid("json");
      const bulk = randomUUID();
      annotateAudit(c, { metadata: { bulk, total: items.length } });
      const result = users.disableMany({ ...actorOf(c), name: c.get("user")?.name ?? null, ip: c.get("clientIp") }, items, bulk);
      annotateAudit(c, { metadata: result.counts });
      return c.json({ result });
    })
    .get("/:id", requirePermission("users:read"), (c) => c.json({ user: users.get(c.req.param("id")) }))
    .post("/:id/links", auditAction("users.link_create"), requirePermission("users:manage"), (c) => {
      const id = c.req.param("id");
      annotateAudit(c, { targetType: "user", targetRef: id });
      const link = users.createLink(actorOf(c), id);
      annotateAudit(c, { action: link.kind === "invite" ? "users.invite_create" : "users.reset_link_create", metadata: { expiresAt: link.expiresAt } });
      return c.json({ link }, 201);
    })
    .post("/:id/disable", auditAction("users.disable"), requirePermission("users:manage"), validate("json", confirmUserSchema), (c) => {
      const id = c.req.param("id");
      annotateAudit(c, { targetType: "user", targetRef: id });
      const result = users.disable(actorOf(c), id, c.req.valid("json").confirm);
      annotateAudit(c, { metadata: result });
      return c.json({ user: users.get(id) });
    })
    .post("/:id/enable", auditAction("users.enable"), requirePermission("users:manage"), (c) => {
      const id = c.req.param("id");
      annotateAudit(c, { targetType: "user", targetRef: id });
      users.enable(id);
      return c.json({ user: users.get(id) });
    })
    .post("/:id/grants", auditAction("users.grant_add"), requirePermission("users:manage"), validate("json", grantInputSchema), (c) => {
      const id = c.req.param("id");
      const input = c.req.valid("json");
      annotateAudit(c, { targetType: "user", targetRef: id, metadata: { grant: input }, ...(input.environmentId ? { envId: input.environmentId } : {}) });
      const grant = users.addGrant(actorOf(c), id, input);
      return c.json({ grant }, 201);
    })
    .patch(
      "/:id/grants/:grantId",
      auditAction("users.grant_change"),
      requirePermission("users:manage"),
      validate("json", updateGrantSchema),
      (c) => {
        const id = c.req.param("id");
        const input = c.req.valid("json");
        annotateAudit(c, { targetType: "user", targetRef: id, metadata: { grantId: c.req.param("grantId"), after: input } });
        const { before, after } = users.updateGrant(actorOf(c), id, c.req.param("grantId"), input);
        annotateAudit(c, { metadata: { before } });
        return c.json({ grant: after });
      },
    )
    .delete("/:id/grants/:grantId", auditAction("users.grant_remove"), requirePermission("users:manage"), (c) => {
      const id = c.req.param("id");
      annotateAudit(c, { targetType: "user", targetRef: id, metadata: { grantId: c.req.param("grantId") } });
      const removed = users.removeGrant(id, c.req.param("grantId"));
      annotateAudit(c, { metadata: { grant: removed } });
      return c.json({ ok: true });
    })
    .get("/:id/sessions", requirePermission("users:read"), (c) =>
      c.json({ sessions: users.sessions(c.req.param("id"), c.get("session")?.id ?? null) }),
    )
    .delete("/:id/sessions", auditAction("users.sessions_revoke"), requirePermission("users:manage"), (c) => {
      const id = c.req.param("id");
      annotateAudit(c, { targetType: "user", targetRef: id });
      const revoked = users.revokeSessions(id);
      annotateAudit(c, { metadata: { revoked } });
      return c.json({ revoked });
    })
    .delete("/:id/sessions/:sessionId", auditAction("users.session_revoke"), requirePermission("users:manage"), (c) => {
      const id = c.req.param("id");
      annotateAudit(c, { targetType: "user", targetRef: id, metadata: { sessionId: c.req.param("sessionId") } });
      users.revokeSession(id, c.req.param("sessionId"));
      return c.json({ revoked: 1 });
    })
    .post("/:id/two-factor/reset", auditAction("users.2fa_reset"), requirePermission("users:manage"), validate("json", confirmUserSchema), (c) => {
      const id = c.req.param("id");
      annotateAudit(c, { targetType: "user", targetRef: id });
      const result = users.resetTwoFactor(id, c.req.valid("json").confirm, actorOf(c));
      annotateAudit(c, { metadata: result });
      return c.json({ user: users.get(id) });
    });
}

/**
 * Public by necessity (the invitee has no session): the token is the
 * credential. Rate limited per IP; the token is never logged or audited.
 */
export function linkRoutes(deps: { users: UsersService; limit?: { max: number; windowMs: number; now?: () => number } }) {
  const limited = rateLimit({ ...(deps.limit ?? { max: 10, windowMs: 60_000 }), key: (c) => `ip:${c.get("clientIp") ?? "unknown"}` });
  return new Hono<AppEnv>()
    .post("/preview", limited, validate("json", z.object({ token: linkTokenSchema })), (c) =>
      c.json({ link: deps.users.previewLink(c.req.valid("json").token) }),
    )
    .post("/accept", auditAction("users.link_use"), limited, validate("json", acceptLinkSchema), async (c) => {
      const { token, password } = c.req.valid("json");
      try {
        const result = await deps.users.acceptLink(token, password);
        annotateAudit(c, {
          action: result.kind === "invite" ? "users.invite_accept" : "users.reset_link_use",
          userId: result.userId,
          targetType: "user",
          targetRef: result.userId,
          metadata: { sessionsRevoked: result.sessionsRevoked },
        });
        return c.json({ kind: result.kind });
      } catch (error) {
        annotateAudit(c, { metadata: { reason: (error as Error).message } });
        throw error;
      }
    });
}
