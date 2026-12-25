import {
  acceptGateFindingSchema,
  assignStackPolicySchema,
  can,
  checkStackSchema,
  createStackSchema,
  deployStackSchema,
  deleteStackSchema,
  downStackSchema,
  type Permission,
  stackActionSchema,
  type StackJobKind,
  updateStackSchema,
  validateStackSchema,
} from "@rampart/shared";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../lib/context.ts";
import { rateLimit } from "../../lib/rate-limit.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { errors } from "../../lib/errors.ts";
import { toIssues, validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import type { PolicyService } from "../policies/service.ts";
import type { PostureService } from "../posture/service.ts";
import { PolicyBlockedError, type StackActor, type StackService } from "./service.ts";

export interface StackRouteDeps {
  stacks: StackService;
  policies: PolicyService;
  posture: PostureService;
  /** Injected in tests. */
  validateLimit?: { max: number; windowMs: number; now?: () => number };
}

const ENV = { envParam: "envId" } as const;
const envParams = z.object({ envId: z.string().min(1) });
const params = z.object({ envId: z.string().min(1), stackId: z.string().min(1) });
const jobParams = params.extend({ jobId: z.string().min(1) });

function actor(c: Context<AppEnv>): StackActor {
  const user = c.get("user");
  return { id: user?.id ?? "", name: user?.name ?? null };
}

function auditStack(c: Context<AppEnv>, row: { id: string; name: string }, envId: string, extra: Record<string, unknown> = {}) {
  annotateAudit(c, { targetType: "stack", targetRef: row.id, envId, metadata: { name: row.name, ...extra } });
}

/** Mounted at /api/environments/:envId/stacks. Every check is per environment. */
export function stackRoutes(deps: StackRouteDeps) {
  const { stacks } = deps;

  // Compose jobs: 202 with the job; output follows over /ws/.../stacks/:stackId/output.
  const job = (kind: Exclude<StackJobKind, "down">, permission: Permission) =>
    [
      auditAction(`stacks.${kind}`),
      requirePermission(permission, ENV),
      validate("param", params),
      async (c: Context<AppEnv>) => {
        const { envId, stackId } = params.parse(c.req.param());
        const body: unknown = await c.req.json().catch(() => ({}));
        const deploys = kind === "deploy" || kind === "redeploy";
        // Parsed here (one handler for every kind), so render a bad body like validate() does: 400 with issues.
        const parse = <T,>(r: { success: true; data: T } | { success: false; error: { issues: Parameters<typeof toIssues>[0] } }): T => {
          if (!r.success) throw errors.validation(toIssues(r.error.issues));
          return r.data;
        };
        const { force, acknowledgedFindings, override } = deploys
          ? parse(deployStackSchema.safeParse(body))
          : { ...parse(stackActionSchema.safeParse(body)), acknowledgedFindings: undefined, override: undefined };
        const row = stacks.require(envId, stackId);
        auditStack(c, row, envId, force ? { force } : {});
        if (deploys) annotateAudit(c, { metadata: { acknowledgedFindings: acknowledgedFindings ?? null, ...(override ? { override: { reason: override.reason } } : {}) } });
        let started: Awaited<ReturnType<StackService["startJob"]>>;
        try {
          started = await stacks.startJob(envId, stackId, kind, {
            force,
            acknowledgedFindings,
            override,
            canOverride: can(c.get("roles"), "policies:override", envId),
            actor: actor(c),
          });
        } catch (error) {
          if (error instanceof PolicyBlockedError) {
            annotateAudit(c, { metadata: { gate: { policy: error.gate.policy, mode: error.gate.mode, blocking: error.gate.items.filter((i) => i.status === "blocking").map((i) => i.key) } } });
          }
          throw error;
        }
        const gate = started.check?.gate;
        annotateAudit(c, {
          metadata: {
            jobId: started.job.id,
            ...(started.check ? { findings: started.check.findings.length, findingsBySeverity: started.check.counts } : {}),
            ...(gate ? { gate: { policy: gate.policy, mode: gate.mode, counts: gate.counts } } : {}),
            ...(started.override ? { override: { id: started.override.id, reason: override?.reason ?? null, blocking: started.override.items.map((i) => i.key) } } : {}),
          },
        });
        return c.json({ job: started.job }, 202);
      },
    ] as const;

  return new Hono<AppEnv>()
    .get("/", requirePermission("stacks:read", ENV), validate("param", envParams), async (c) => {
      const { envId } = c.req.valid("param");
      const [list, compose] = await Promise.all([stacks.list(envId), stacks.composeAvailability()]);
      return c.json({ ...list, compose });
    })
    .post(
      "/validate",
      auditAction("stacks.validate"),
      requirePermission("stacks:manage", ENV),
      rateLimit(deps.validateLimit ?? { max: 30, windowMs: 60_000 }),
      validate("param", envParams),
      validate("json", validateStackSchema),
      async (c) => {
        const { envId } = c.req.valid("param");
        const body = c.req.valid("json");
        const row = body.stackId ? stacks.require(envId, body.stackId) : null;
        const result = await stacks.validate(envId, {
          name: row?.name ?? body.name ?? "stack",
          composeYaml: body.composeYaml,
          env: body.env ?? row?.envFile ?? null,
        });
        annotateAudit(c, { envId, metadata: { ok: result.ok, ...(row ? { name: row.name } : {}) } });
        return c.json({ result });
      },
    )
    .post(
      "/check",
      auditAction("stacks.check"),
      requirePermission("stacks:manage", ENV),
      rateLimit(deps.validateLimit ?? { max: 30, windowMs: 60_000 }),
      validate("param", envParams),
      validate("json", checkStackSchema),
      async (c) => {
        const { envId } = c.req.valid("param");
        const body = c.req.valid("json");
        const row = body.stackId ? stacks.require(envId, body.stackId) : null;
        const result = await stacks.check(envId, {
          name: row?.name ?? body.name ?? "stack",
          composeYaml: body.composeYaml,
          env: body.env ?? row?.envFile ?? null,
        });
        annotateAudit(c, { envId, metadata: { findings: result.findings.length, ...(row ? { name: row.name } : {}) } });
        return c.json({ result });
      },
    )
    .post("/:stackId/check", auditAction("stacks.check"), requirePermission("stacks:operate", ENV), validate("param", params), async (c) => {
      const { envId, stackId } = c.req.valid("param");
      const row = stacks.require(envId, stackId);
      const result = await stacks.check(envId, { name: row.name, composeYaml: row.composeYaml, env: row.envFile }, { stack: row });
      auditStack(c, row, envId, { findings: result.findings.length, gate: { policy: result.gate.policy, counts: result.gate.counts } });
      return c.json({ result });
    })
    // Kept output of finished jobs. Same audience as the live output (operators);
    // reading it isn't audited, the jobs are.
    .get("/:stackId/jobs", requirePermission("stacks:operate", ENV), validate("param", params), (c) => {
      const { envId, stackId } = c.req.valid("param");
      const row = stacks.require(envId, stackId);
      c.header("Cache-Control", "no-store");
      return c.json({ jobs: stacks.logs.list(row.id) });
    })
    .get("/:stackId/jobs/:jobId", requirePermission("stacks:operate", ENV), validate("param", jobParams), (c) => {
      const { envId, stackId, jobId } = c.req.valid("param");
      const row = stacks.require(envId, stackId);
      const log = stacks.logs.get(row.id, jobId);
      if (!log) throw errors.notFound("No kept output for this operation: it's still running, or older than the last few kept");
      c.header("Cache-Control", "no-store");
      return c.json(log);
    })
    .get("/:stackId/policy", requirePermission("stacks:read", ENV), validate("param", params), (c) => {
      const { envId, stackId } = c.req.valid("param");
      const row = stacks.require(envId, stackId);
      return c.json({ state: deps.policies.stackPolicy(row).state, history: deps.policies.history(row.id) });
    })
    .put(
      "/:stackId/policy",
      auditAction("stacks.policy"),
      requirePermission("policies:assign", ENV),
      validate("param", params),
      validate("json", assignStackPolicySchema),
      (c) => {
        const { envId, stackId } = c.req.valid("param");
        const { policyId, reason } = c.req.valid("json");
        const row = stacks.require(envId, stackId);
        const before = deps.policies.stackPolicy(row).state;
        auditStack(c, row, envId, { from: before.stackPolicy?.name ?? null, policyId, reason: reason ?? null });
        const { state, weakened, overrideId } = deps.policies.assignStack(row, policyId, reason, { id: actor(c).id });
        annotateAudit(c, { metadata: { to: state.stackPolicy?.name ?? null, effective: state.effective.name, weakened, overrideId } });
        return c.json({ state });
      },
    )
    .post(
      "/:stackId/gate/accept",
      auditAction("posture.accept"),
      requirePermission("posture:accept", ENV),
      validate("param", params),
      validate("json", acceptGateFindingSchema),
      async (c) => {
        const { envId, stackId } = c.req.valid("param");
        const input = c.req.valid("json");
        const row = stacks.require(envId, stackId);
        const subject = `${row.name}/${input.service}`;
        annotateAudit(c, { targetType: "finding", targetRef: subject, envId, metadata: { planned: true, ruleId: input.ruleId, subject, days: input.days, reason: input.reason } });
        // Only what the stack's current check actually finds can be accepted here.
        const check = await stacks.check(envId, { name: row.name, composeYaml: row.composeYaml, env: row.envFile }, { stack: row });
        const found = check.findings.find((f) => f.ruleId === input.ruleId && f.service === input.service);
        if (!found) throw errors.notFound("That finding isn't in the stack's current check");
        const { finding, from, until } = deps.posture.acceptPlanned(
          envId,
          { ruleId: found.ruleId, subject, project: row.name, severity: found.severity, detail: found.detail, secrets: found.secrets },
          { days: input.days, reason: input.reason },
          { id: actor(c).id },
        );
        annotateAudit(c, { metadata: { severity: found.severity, from, acceptedUntil: until.toISOString() } });
        return c.json({ finding });
      },
    )
    .post(
      "/",
      auditAction("stacks.create"),
      requirePermission("stacks:manage", ENV),
      validate("param", envParams),
      validate("json", createStackSchema),
      async (c) => {
        const { envId } = c.req.valid("param");
        const input = c.req.valid("json");
        annotateAudit(c, { targetType: "stack", envId, metadata: { name: input.name, env: Boolean(input.env) } });
        const row = await stacks.create(envId, input, actor(c));
        auditStack(c, row, envId);
        return c.json({ stack: await stacks.detail(envId, row.id, { canReadFile: true }) }, 201);
      },
    )
    .get("/:stackId", requirePermission("stacks:read", ENV), validate("param", params), async (c) => {
      const { envId, stackId } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      const canReadFile = can(c.get("roles"), "stacks:operate", envId);
      return c.json({ stack: await stacks.detail(envId, stackId, { canReadFile }) });
    })
    .put(
      "/:stackId",
      auditAction("stacks.update"),
      requirePermission("stacks:manage", ENV),
      validate("param", params),
      validate("json", updateStackSchema),
      async (c) => {
        const { envId, stackId } = c.req.valid("param");
        auditStack(c, stacks.require(envId, stackId), envId);
        // Only whether the .env changed is recorded, never its content.
        const { row, envChanged } = await stacks.update(envId, stackId, c.req.valid("json"));
        annotateAudit(c, { metadata: { envChanged } });
        return c.json({ stack: await stacks.detail(envId, row.id, { canReadFile: true }) });
      },
    )
    .delete(
      "/:stackId",
      auditAction("stacks.delete"),
      requirePermission("stacks:manage", ENV),
      validate("param", params),
      validate("json", deleteStackSchema),
      async (c) => {
        const { envId, stackId } = c.req.valid("param");
        auditStack(c, stacks.require(envId, stackId), envId);
        const removed = await stacks.remove(envId, stackId, c.req.valid("json").confirmName);
        return c.json({ deleted: removed.id });
      },
    )
    .post("/:stackId/deploy", ...job("deploy", "stacks:manage"))
    .post("/:stackId/redeploy", ...job("redeploy", "stacks:operate"))
    .post("/:stackId/pull", ...job("pull", "stacks:operate"))
    .post("/:stackId/stop", ...job("stop", "stacks:operate"))
    .post("/:stackId/start", ...job("start", "stacks:operate"))
    .post(
      "/:stackId/down",
      auditAction("stacks.down"),
      requirePermission("stacks:manage", ENV),
      validate("param", params),
      validate("json", downStackSchema),
      async (c) => {
        const { envId, stackId } = c.req.valid("param");
        const { confirmName, removeVolumes, force } = c.req.valid("json");
        auditStack(c, stacks.require(envId, stackId), envId, { removeVolumes, ...(force ? { force } : {}) });
        const started = await stacks.startJob(envId, stackId, "down", { force, removeVolumes, confirmName, actor: actor(c) });
        annotateAudit(c, { metadata: { jobId: started.job.id } });
        return c.json({ job: started.job }, 202);
      },
    );
}
