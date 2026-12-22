import { randomUUID } from "node:crypto";
import { acceptFindingSchema, bulkAcceptFindingsSchema, findingsQuerySchema, revokeAcceptanceSchema } from "@rampart/shared";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../lib/context.ts";
import { rateLimit } from "../../lib/rate-limit.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import type { PostureService } from "./service.ts";

export interface PostureRouteDeps {
  posture: PostureService;
  /** Injected in tests. */
  evaluateLimit?: { max: number; windowMs: number; now?: () => number };
}

const ENV = { envParam: "envId" } as const;
const envParams = z.object({ envId: z.string().min(1) });
const findingParams = z.object({ envId: z.string().min(1), id: z.string().uuid() });

/** Mounted at /api/environments/:envId/posture. */
export function postureRoutes(deps: PostureRouteDeps) {
  const { posture } = deps;
  return new Hono<AppEnv>()
    .get("/", requirePermission("posture:read", ENV), validate("param", envParams), (c) => {
      c.header("Cache-Control", "no-store");
      return c.json({ posture: posture.summary(c.req.valid("param").envId) });
    })
    .get("/findings", requirePermission("posture:read", ENV), validate("param", envParams), validate("query", findingsQuerySchema), async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json(await posture.findings(c.req.valid("param").envId, c.req.valid("query")));
    })
    .get("/findings/:id", requirePermission("posture:read", ENV), validate("param", findingParams), (c) => {
      const { envId, id } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      return c.json({ finding: posture.finding(envId, id) });
    })
    .post(
      "/findings/bulk-accept",
      auditAction("posture.bulk_accept"),
      requirePermission("posture:accept", ENV),
      validate("param", envParams),
      validate("json", bulkAcceptFindingsSchema),
      (c) => {
        const { envId } = c.req.valid("param");
        const input = c.req.valid("json");
        const bulk = randomUUID();
        annotateAudit(c, { targetType: "environment", targetRef: envId, envId, metadata: { bulk, days: input.days, reason: input.reason, total: input.ids.length } });
        const user = c.get("user");
        const result = posture.acceptMany(envId, input, { id: user?.id ?? "", name: user?.name ?? null, ip: c.get("clientIp") }, bulk);
        annotateAudit(c, { metadata: result.counts });
        return c.json({ result });
      },
    )
    .post(
      "/findings/:id/accept",
      auditAction("posture.accept"),
      requirePermission("posture:accept", ENV),
      validate("param", findingParams),
      validate("json", acceptFindingSchema),
      (c) => {
        const { envId, id } = c.req.valid("param");
        const input = c.req.valid("json");
        annotateAudit(c, { targetType: "finding", targetRef: id, envId, metadata: { days: input.days, reason: input.reason } });
        const { finding, row, until } = posture.accept(envId, id, input, { id: c.get("user")?.id ?? "" });
        annotateAudit(c, {
          metadata: { ruleId: row.ruleId, subject: row.targetRef, severity: row.severity, from: row.status, acceptedUntil: until.toISOString() },
        });
        return c.json({ finding });
      },
    )
    .post(
      "/findings/:id/revoke",
      auditAction("posture.revoke"),
      requirePermission("posture:accept", ENV),
      validate("param", findingParams),
      validate("json", revokeAcceptanceSchema),
      (c) => {
        const { envId, id } = c.req.valid("param");
        const { reason } = c.req.valid("json");
        annotateAudit(c, { targetType: "finding", targetRef: id, envId, metadata: { reason: reason ?? null } });
        const { finding, row } = posture.revoke(envId, id, reason, { id: c.get("user")?.id ?? "" });
        annotateAudit(c, { metadata: { ruleId: row.ruleId, subject: row.targetRef } });
        return c.json({ finding });
      },
    )
    .post(
      "/evaluate",
      auditAction("posture.evaluate"),
      requirePermission("posture:read", ENV),
      rateLimit({ ...(deps.evaluateLimit ?? { max: 1, windowMs: 10_000 }), key: (c) => `posture:${c.req.param("envId") ?? ""}` }),
      validate("param", envParams),
      async (c) => {
        const { envId } = c.req.valid("param");
        annotateAudit(c, { targetType: "environment", targetRef: envId, envId });
        const summary = await posture.evaluateNow(envId);
        annotateAudit(c, { metadata: { score: summary.score, grade: summary.grade, open: summary.statusCounts.open } });
        return c.json({ posture: summary });
      },
    );
}
