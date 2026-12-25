import { type AgentSetupView, can, createAgentEnvironmentSchema, enrollmentOptionsSchema, revokeAgentSchema } from "@rampart/shared";
import { enrollRequestSchema } from "@rampart/tunnel";
import { Hono } from "hono";
import type { AppEnv } from "../../lib/context.ts";
import { rateLimit } from "../../lib/rate-limit.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import type { HealthMonitor } from "../environments/health.ts";
import { toEnvironmentView } from "../environments/schema.ts";
import type { AgentService } from "./service.ts";

type Limit = { max: number; windowMs: number; now?: () => number };

/**
 * The one route an agent calls over HTTP: spending its enrollment token. No
 * session (the token is the credential); rate limited per source IP, and its
 * failures go through the anonymous-failure audit limiter like sign-ins.
 */
export function agentEnrollRoutes(deps: { agents: AgentService; enrollLimit?: Limit }) {
  return new Hono<AppEnv>().post(
    "/enroll",
    auditAction("agents.enroll"),
    rateLimit({ ...(deps.enrollLimit ?? { max: 10, windowMs: 60_000 }), key: (c) => `enroll:${c.get("clientIp") ?? "unknown"}` }),
    validate("json", enrollRequestSchema),
    (c) => {
      const { response, env, keyFingerprint } = deps.agents.enroll(c.req.valid("json"), c.get("clientIp") ?? null);
      const { agent } = c.req.valid("json");
      annotateAudit(c, {
        targetType: "environment",
        targetRef: env.id,
        envId: env.id,
        metadata: { name: env.name, keyFingerprint, agentMode: agent.mode, agentVersion: agent.version, hostname: agent.hostname },
      });
      return c.json(response, 201);
    },
  );
}

/** Admin routes for agent environments, under /api/environments. */
export function agentEnvironmentRoutes(deps: { agents: AgentService; monitor: HealthMonitor; version: string }) {
  const { agents, monitor } = deps;
  return new Hono<AppEnv>()
    .get("/agents/setup", requirePermission("environments:manage"), (c) => {
      const setup: AgentSetupView = { ...agents.setup(), version: deps.version };
      c.header("Cache-Control", "no-store");
      return c.json({ setup });
    })
    .post(
      "/agents",
      auditAction("environments.create"),
      requirePermission("environments:manage"),
      validate("json", createAgentEnvironmentSchema),
      (c) => {
        const user = c.get("user");
        const { env, enrollment } = agents.create(c.req.valid("json"), user?.id ?? null);
        annotateAudit(c, {
          targetType: "environment",
          targetRef: env.id,
          envId: env.id,
          metadata: { name: env.name, type: "agent", trust: enrollment.trust.mode, enrollmentExpiresAt: enrollment.expiresAt },
        });
        return c.json(
          {
            environment: toEnvironmentView(env, { canManage: true, health: monitor.snapshot(env), agent: agents.view(env.id, { canManage: true }) }),
            enrollment,
          },
          201,
        );
      },
    )
    .get("/:envId/agent", requirePermission("environments:read", { envParam: "envId" }), (c) => {
      const canManage = can(c.get("roles"), "environments:manage");
      return c.json({ agent: agents.view(agents.requireAgentEnv(c.req.param("envId")).id, { canManage }) });
    })
    .post(
      "/:envId/agent/enrollment",
      auditAction("agents.enrollment_issued"),
      requirePermission("environments:manage"),
      validate("json", enrollmentOptionsSchema),
      (c) => {
        const envId = c.req.param("envId");
        annotateAudit(c, { targetType: "environment", targetRef: envId, envId });
        const enrollment = agents.issueEnrollment(envId, c.req.valid("json"), c.get("user")?.id ?? null);
        annotateAudit(c, { metadata: { trust: enrollment.trust.mode, expiresAt: enrollment.expiresAt } });
        return c.json({ enrollment }, 201);
      },
    )
    .post(
      "/:envId/agent/revoke",
      auditAction("agents.revoked"),
      requirePermission("environments:manage"),
      validate("json", revokeAgentSchema),
      (c) => {
        const envId = c.req.param("envId");
        annotateAudit(c, { targetType: "environment", targetRef: envId, envId });
        const { env, keyFingerprint, scansDropped } = agents.revoke(envId, c.req.valid("json").confirmName);
        annotateAudit(c, { metadata: { name: env.name, keyFingerprint, ...(scansDropped ? { scansDropped } : {}) } });
        return c.json({ agent: agents.view(env.id, { canManage: true }) });
      },
    );
}
