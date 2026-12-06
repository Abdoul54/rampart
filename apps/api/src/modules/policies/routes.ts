import {
  assignEnvironmentPolicySchema,
  can,
  deletePolicySchema,
  importPolicySchema,
  type PolicyView,
  policyDryRunSchema,
  policySpecSchema,
} from "@rampart/shared";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../lib/context.ts";
import { requireAuth, requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import type { EnvironmentService } from "../environments/service.ts";
import type { PostureService } from "../posture/service.ts";
import type { StackService } from "../stacks/service.ts";
import { dryRun } from "./dry-run.ts";
import type { PolicyService } from "./service.ts";

const idParams = z.object({ id: z.string().min(1).max(64) });
const ENV = { envParam: "envId" } as const;
const envParams = z.object({ envId: z.string().min(1) });

const actorOf = (c: Context<AppEnv>) => ({ id: c.get("user")?.id ?? "" });

/** Only the environments and stacks the caller can see are listed as assignments. */
function visible(c: Context<AppEnv>, view: PolicyView): PolicyView {
  const roles = c.get("roles");
  return {
    ...view,
    assignedTo: {
      environments: view.assignedTo.environments.filter((e) => can(roles, "environments:read", e.id)),
      stacks: view.assignedTo.stacks.filter((s) => can(roles, "stacks:read", s.environmentId)),
    },
  };
}

/**
 * Mounted at /api/policies. Everyone signed in can read policies (they say
 * what gates their deploys). Writing is policies:manage with a *global*
 * grant: a policy can apply to every environment.
 */
export function policyRoutes(deps: { policies: PolicyService }) {
  const { policies } = deps;
  return new Hono<AppEnv>()
    .get("/", requireAuth(), (c) => c.json({ policies: policies.list().map((p) => visible(c, p)) }))
    .get("/:id", requireAuth(), validate("param", idParams), (c) => c.json({ policy: visible(c, policies.view(c.req.valid("param").id)) }))
    .get("/:id/export", requireAuth(), validate("param", idParams), (c) => {
      const { name, yaml } = policies.exportYaml(c.req.valid("param").id);
      c.header("Content-Type", "application/yaml; charset=utf-8");
      c.header("Content-Disposition", `attachment; filename="${name}.rampart-policy.yaml"`);
      return c.body(yaml);
    })
    .post("/", auditAction("policies.create"), requirePermission("policies:manage"), validate("json", policySpecSchema), (c) => {
      const policy = policies.create(c.req.valid("json"), actorOf(c));
      annotateAudit(c, { targetType: "policy", targetRef: policy.id, metadata: { name: policy.name, spec: policy.spec } });
      return c.json({ policy }, 201);
    })
    .post("/import", auditAction("policies.import"), requirePermission("policies:manage"), validate("json", importPolicySchema), (c) => {
      const policy = policies.importYaml(c.req.valid("json").yaml, actorOf(c));
      annotateAudit(c, { targetType: "policy", targetRef: policy.id, metadata: { name: policy.name, spec: policy.spec } });
      return c.json({ policy }, 201);
    })
    .put("/:id", auditAction("policies.update"), requirePermission("policies:manage"), validate("param", idParams), validate("json", policySpecSchema), (c) => {
      const { id } = c.req.valid("param");
      annotateAudit(c, { targetType: "policy", targetRef: id });
      const { policy, weakened, before } = policies.update(id, c.req.valid("json"), actorOf(c));
      annotateAudit(c, { metadata: { name: policy.name, before, after: policy.spec, weakened } });
      return c.json({ policy, weakened });
    })
    .delete("/:id", auditAction("policies.delete"), requirePermission("policies:manage"), validate("param", idParams), validate("json", deletePolicySchema), (c) => {
      const { id } = c.req.valid("param");
      annotateAudit(c, { targetType: "policy", targetRef: id });
      const spec = policies.remove(id, c.req.valid("json").confirmName);
      annotateAudit(c, { metadata: { name: spec.name, spec } });
      return c.json({ ok: true });
    });
}

/** Mounted at /api/environments/:envId/policy. */
export function environmentPolicyRoutes(deps: { environments: EnvironmentService; policies: PolicyService; stacks: StackService; posture: PostureService }) {
  const { policies } = deps;
  return new Hono<AppEnv>()
    .get("/", requirePermission("environments:read", ENV), validate("param", envParams), (c) => {
      const { envId } = c.req.valid("param");
      return c.json({ policy: policies.environmentPolicy(envId).ref });
    })
    .put("/", auditAction("policies.assign"), requirePermission("policies:assign", ENV), validate("param", envParams), validate("json", assignEnvironmentPolicySchema), (c) => {
      const { envId } = c.req.valid("param");
      const { policyId, reason } = c.req.valid("json");
      annotateAudit(c, { targetType: "environment", targetRef: envId, envId, metadata: { policyId, reason: reason ?? null } });
      const { from, to, weakened } = policies.assignEnvironment(envId, policyId, reason, actorOf(c));
      annotateAudit(c, { metadata: { from: from.ref.name, to: to.ref.name, mode: to.ref.mode, weakened } });
      return c.json({ policy: to.ref, weakened });
    })
    .post("/dry-run", auditAction("policies.dry_run"), requirePermission("posture:read", ENV), validate("param", envParams), validate("json", policyDryRunSchema), async (c) => {
      const { envId } = c.req.valid("param");
      const { policyId, spec, asBlock } = c.req.valid("json");
      annotateAudit(c, { targetType: "environment", targetRef: envId, envId, metadata: { policyId: policyId ?? null, draft: spec ? spec.name : null, asBlock } });
      const result = await dryRun({ ...deps, envId, policy: policyId !== undefined ? { id: policyId } : { spec }, asBlock });
      annotateAudit(c, { metadata: { policy: result.policy.name, ...result.counts } });
      c.header("Cache-Control", "no-store");
      return c.json({ dryRun: result });
    });
}
