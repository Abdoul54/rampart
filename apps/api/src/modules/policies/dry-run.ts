import { gate, type GateFinding } from "@rampart/policy";
import type { DryRunStack, DryRunSubject, PolicyDryRun } from "@rampart/shared";
import type { EnvironmentService } from "../environments/service.ts";
import type { PostureService } from "../posture/service.ts";
import type { StackService } from "../stacks/service.ts";
import type { PolicyService, ResolvedPolicy } from "./service.ts";

/**
 * What a policy would block or flag in one environment right now: every
 * managed stack as if deployed now (with that policy, not its own), and the
 * open findings of running containers it would flag. Reads only.
 */
export async function dryRun(deps: {
  environments: EnvironmentService;
  policies: PolicyService;
  stacks: StackService;
  posture: PostureService;
  envId: string;
  /** A saved policy, or a draft (validated like an import, never stored). */
  policy: { id: string } | { spec: unknown };
  asBlock: boolean;
}): Promise<PolicyDryRun> {
  const env = deps.environments.require(deps.envId);
  const base = "id" in deps.policy ? deps.policies.require(deps.policy.id) : deps.policies.draft(deps.policy.spec);
  const mode = deps.asBlock ? "block" : base.spec.mode;
  const policy: ResolvedPolicy = { ref: { ...base.ref, mode }, spec: { ...base.spec, mode } };

  const stacks: DryRunStack[] = [];
  for (const row of deps.stacks.rows(deps.envId).sort((a, b) => a.name.localeCompare(b.name))) {
    try {
      const check = await deps.stacks.check(deps.envId, { name: row.name, composeYaml: row.composeYaml, env: row.envFile }, { policy });
      stacks.push({ id: row.id, name: row.name, gate: check.gate, error: null });
    } catch (error) {
      stacks.push({ id: row.id, name: row.name, gate: null, error: (error as Error).message.slice(0, 300) });
    }
  }

  const open = (await deps.posture.findings(deps.envId, { status: ["open"] })).findings;
  const bySubject = new Map<string, GateFinding[]>();
  for (const f of open) {
    const list = bySubject.get(f.subject) ?? [];
    list.push({
      ruleId: f.ruleId,
      severity: f.severity,
      subject: f.subject,
      service: f.project ? f.subject.slice(f.project.length + 1) : null,
      detail: f.detail,
      accepted: false,
      exemptReason: f.exempt ? f.exception : null,
    });
    bySubject.set(f.subject, list);
  }
  const subjects: DryRunSubject[] = [];
  for (const [subject, findings] of [...bySubject].sort(([a], [b]) => a.localeCompare(b))) {
    const items = gate(policy.spec, { findings }).items.filter((i) => i.status === "blocking");
    if (items.length) subjects.push({ subject, items });
  }

  return {
    policy: policy.ref,
    asMode: mode,
    environment: { id: env.id, name: env.name },
    stacks,
    subjects,
    counts: {
      stacksBlocked: stacks.filter((s) => s.gate?.blocked).length,
      subjectsFlagged: subjects.length,
      findingsFlagged: subjects.reduce((n, s) => n + s.items.length, 0),
    },
    evaluatedAt: deps.posture.summary(deps.envId).evaluatedAt,
  };
}
