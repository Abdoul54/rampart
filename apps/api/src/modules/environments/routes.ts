import { type AgentView, can, type RoleAssignment } from "@rampart/shared";
import { Hono } from "hono";
import type { AppEnv } from "../../lib/context.ts";
import { rateLimit } from "../../lib/rate-limit.ts";
import { requireAuth, requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import type { HealthMonitor } from "./health.ts";
import {
  createEnvironmentSchema,
  deleteEnvironmentSchema,
  redactHealth,
  testConnectionSchema,
  toEnvironmentView,
  updateEnvironmentSchema,
} from "./schema.ts";
import { EnvironmentService } from "./service.ts";

export interface EnvironmentRouteDeps {
  environments: EnvironmentService;
  monitor: HealthMonitor;
  /** DOCKER_HOST as seen by the API process, for the "detect local" suggestion. */
  dockerHost: string | undefined;
  /** An agent environment's agent (agents module). */
  agentView?: (envId: string, opts: { canManage: boolean }) => AgentView;
  /** Injected in tests. */
  testConnectionLimit?: { max: number; windowMs: number; now?: () => number };
}

const canManage = (roles: RoleAssignment[]) => can(roles, "environments:manage");

export function environmentRoutes(deps: EnvironmentRouteDeps) {
  const { environments, monitor } = deps;
  const view = (row: Parameters<typeof toEnvironmentView>[0], roles: RoleAssignment[]) =>
    toEnvironmentView(row, {
      canManage: canManage(roles),
      health: monitor.snapshot(row),
      agent: row.type === "agent" ? deps.agentView?.(row.id, { canManage: canManage(roles) }) : null,
    });

  return (
    new Hono<AppEnv>()
      // Any signed-in user; filtered to the environments their grants cover.
      .get("/", requireAuth(), (c) => {
        const roles = c.get("roles");
        const rows = environments.list().filter((row) => can(roles, "environments:read", row.id));
        return c.json({ environments: rows.map((row) => view(row, roles)) });
      })
      .get("/suggested-endpoint", requirePermission("environments:manage"), (c) =>
        c.json({ endpoint: EnvironmentService.suggestedEndpoint(deps.dockerHost) }),
      )
      .post(
        "/test-connection",
        auditAction("environments.test_connection"),
        requirePermission("environments:manage"),
        rateLimit(deps.testConnectionLimit ?? { max: 10, windowMs: 60_000 }),
        validate("json", testConnectionSchema),
        async (c) => {
          const { endpoint } = c.req.valid("json");
          const result = await environments.testConnection(endpoint);
          annotateAudit(c, { metadata: { status: result.status, error: result.error?.code ?? null } });
          return c.json({ result });
        },
      )
      .post(
        "/",
        auditAction("environments.create"),
        requirePermission("environments:manage"),
        validate("json", createEnvironmentSchema),
        (c) => {
          const row = environments.create(c.req.valid("json"));
          annotateAudit(c, {
            targetType: "environment",
            targetRef: row.id,
            envId: row.id,
            metadata: { name: row.name },
          });
          return c.json({ environment: view(row, c.get("roles")) }, 201);
        },
      )
      .get("/:envId", requirePermission("environments:read", { envParam: "envId" }), (c) => {
        const row = environments.require(c.req.param("envId"));
        return c.json({ environment: view(row, c.get("roles")) });
      })
      .post(
        "/:envId/check",
        auditAction("environments.check"),
        requirePermission("environments:read", { envParam: "envId" }),
        async (c) => {
          const row = environments.require(c.req.param("envId"));
          const snapshot = await monitor.check(row);
          annotateAudit(c, { targetType: "environment", targetRef: row.id });
          return c.json({
            environment: view(environments.require(row.id), c.get("roles")),
            health: redactHealth(snapshot, canManage(c.get("roles"))),
          });
        },
      )
      .patch(
        "/:envId",
        auditAction("environments.update"),
        requirePermission("environments:manage"),
        validate("json", updateEnvironmentSchema),
        (c) => {
          const id = c.req.param("envId");
          const { row, previousName, changed } = environments.update(id, c.req.valid("json"));
          annotateAudit(c, {
            targetType: "environment",
            targetRef: id,
            envId: id,
            metadata: { name: row.name, previousName, changed },
          });
          return c.json({ environment: view(row, c.get("roles")) });
        },
      )
      .delete(
        "/:envId",
        auditAction("environments.delete"),
        requirePermission("environments:manage"),
        validate("json", deleteEnvironmentSchema),
        (c) => {
          const id = c.req.param("envId");
          annotateAudit(c, { targetType: "environment", targetRef: id, envId: id });
          const removed = environments.remove(id, c.req.valid("json").confirmName);
          annotateAudit(c, { metadata: { name: removed.name } });
          return c.json({ deleted: removed.id });
        },
      )
  );
}
