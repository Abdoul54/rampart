import type { PolicyMode, PolicySpec } from "@rampart/policy";
import type { FindingDetail, PolicyDryRun, PolicyOverrideView, PolicyRef, PolicyView, StackPolicyState } from "@rampart/shared";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api/client";
import { ApiRequestError, unwrap } from "./api/errors";

export const policyKeys = {
  all: ["policies"] as const,
  list: () => [...policyKeys.all, "list"] as const,
  detail: (id: string) => [...policyKeys.all, "detail", id] as const,
  environment: (envId: string) => [...policyKeys.all, "environment", envId] as const,
  stack: (envId: string, stackId: string) => [...policyKeys.all, "stack", envId, stackId] as const,
};

const p = api.api.policies;
const e = (envId: string) => api.api.environments[":envId"].policy;
const s = (envId: string) => api.api.environments[":envId"].stacks;

export const policiesQuery = () =>
  queryOptions({
    queryKey: policyKeys.list(),
    queryFn: async (): Promise<PolicyView[]> => (await unwrap(await p.$get())).policies as PolicyView[],
  });

export const environmentPolicyQuery = (envId: string) =>
  queryOptions({
    queryKey: policyKeys.environment(envId),
    queryFn: async (): Promise<PolicyRef> => (await unwrap(await e(envId).$get({ param: { envId } }))).policy,
  });

export const stackPolicyQuery = (envId: string, stackId: string) =>
  queryOptions({
    queryKey: policyKeys.stack(envId, stackId),
    queryFn: async (): Promise<{ state: StackPolicyState; history: PolicyOverrideView[] }> =>
      (await unwrap(await s(envId)[":stackId"].policy.$get({ param: { envId, stackId } }))) as { state: StackPolicyState; history: PolicyOverrideView[] },
  });

export const policyApi = {
  create: async (spec: PolicySpec): Promise<PolicyView> => (await unwrap(await p.$post({ json: spec }))).policy as PolicyView,
  importYaml: async (yaml: string): Promise<PolicyView> => (await unwrap(await p.import.$post({ json: { yaml } }))).policy as PolicyView,
  update: async (id: string, spec: PolicySpec): Promise<{ policy: PolicyView; weakened: string[] }> =>
    (await unwrap(await p[":id"].$put({ param: { id }, json: spec }))) as { policy: PolicyView; weakened: string[] },
  remove: async (id: string, confirmName: string) => unwrap(await p[":id"].$delete({ param: { id }, json: { confirmName } })),
  /** Plain link: the browser downloads it (same-origin cookie). */
  exportHref: (id: string) => `/api/policies/${encodeURIComponent(id)}/export`,
  exportText: async (id: string): Promise<string> => {
    const res = await p[":id"].export.$get({ param: { id } });
    if (!res.ok) await unwrap(res as never);
    return res.text();
  },
  assignEnvironment: async (envId: string, policyId: string, reason?: string): Promise<PolicyRef> =>
    (await unwrap(await e(envId).$put({ param: { envId }, json: { policyId, ...(reason ? { reason } : {}) } }))).policy,
  /** A saved policy, or the editor's unsaved draft. */
  dryRun: async (envId: string, policy: { policyId: string } | { spec: PolicySpec }, asBlock = true): Promise<PolicyDryRun> =>
    (await unwrap(await e(envId)["dry-run"].$post({ param: { envId }, json: { ...policy, asBlock } }))).dryRun as PolicyDryRun,
  assignStack: async (envId: string, stackId: string, policyId: string | null, reason?: string): Promise<StackPolicyState> =>
    (await unwrap(await s(envId)[":stackId"].policy.$put({ param: { envId, stackId }, json: { policyId, ...(reason ? { reason } : {}) } }))).state as StackPolicyState,
  /** Accept a pre-deploy finding from the gate: it becomes an accepted finding on `stack/service`. */
  acceptGate: async (envId: string, stackId: string, body: { ruleId: string; service: string; reason: string; days: number }): Promise<FindingDetail> =>
    (await unwrap(await s(envId)[":stackId"].gate.accept.$post({ param: { envId, stackId }, json: body }))).finding as FindingDetail,
};

/**
 * The API refuses a policy weaker than the one it would replace (409) and
 * lists how it's weaker ("RP-C001 critical: block → warn"). null: another error.
 */
export function weakenings(error: unknown): string[] | null {
  if (!(error instanceof ApiRequestError) || error.status !== 409) return null;
  const list = (error.issues ?? []).filter((i) => i.path === "weaker").map((i) => i.message);
  return list.length ? list : null;
}

export const MODE_LABEL: Record<PolicyMode, string> = { warn: "Warn", block: "Block" };

/** "strict · block" for pickers and labels. */
export const policyLabel = (p: Pick<PolicyRef, "name" | "mode">) => `${p.name} · ${p.mode}`;
