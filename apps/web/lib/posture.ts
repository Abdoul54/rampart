import type {
  ComposeCheckResult,
  FindingDetail,
  FindingSeverity,
  FindingStatus,
  FindingsResponse,
  PostureSummary,
} from "@bulkhead/shared";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api/client";
import { ApiRequestError, unwrap } from "./api/errors";

export interface FindingFilters {
  severity?: FindingSeverity[];
  status?: FindingStatus[];
  rule?: string;
  stack?: string;
  container?: string;
}

export const postureKeys = {
  all: (envId: string) => ["posture", envId] as const,
  summary: (envId: string) => ["posture", envId, "summary"] as const,
  findings: (envId: string, filters: FindingFilters) => ["posture", envId, "findings", filters] as const,
  finding: (envId: string, id: string) => ["posture", envId, "finding", id] as const,
};

const p = (envId: string) => api.api.environments[":envId"].posture;
const s = (envId: string) => api.api.environments[":envId"].stacks;

function toQuery(f: FindingFilters): Record<string, string> {
  const q: Record<string, string> = {};
  if (f.severity?.length) q.severity = f.severity.join(",");
  if (f.status?.length) q.status = f.status.join(",");
  if (f.rule) q.rule = f.rule;
  if (f.stack) q.stack = f.stack;
  if (f.container) q.container = f.container;
  return q;
}

export const postureQuery = (envId: string) =>
  queryOptions({
    queryKey: postureKeys.summary(envId),
    queryFn: async (): Promise<PostureSummary> => (await unwrap(await p(envId).$get({ param: { envId } }))).posture,
    refetchInterval: 30_000,
  });

export const findingsQuery = (envId: string, filters: FindingFilters) =>
  queryOptions({
    queryKey: postureKeys.findings(envId, filters),
    queryFn: async (): Promise<FindingsResponse> =>
      unwrap(await p(envId).findings.$get({ param: { envId }, query: toQuery(filters) } as never)) as Promise<FindingsResponse>,
    refetchInterval: 30_000,
  });

export const findingQuery = (envId: string, id: string) =>
  queryOptions({
    queryKey: postureKeys.finding(envId, id),
    queryFn: async (): Promise<FindingDetail> => (await unwrap(await p(envId).findings[":id"].$get({ param: { envId, id } }))).finding,
    retry: (count, error) => !(error instanceof ApiRequestError && error.status === 404) && count < 3,
  });

export const postureApi = {
  accept: async (envId: string, id: string, body: { reason: string; days: number }): Promise<FindingDetail> =>
    (await unwrap(await p(envId).findings[":id"].accept.$post({ param: { envId, id }, json: body }))).finding,
  revoke: async (envId: string, id: string, reason?: string): Promise<FindingDetail> =>
    (await unwrap(await p(envId).findings[":id"].revoke.$post({ param: { envId, id }, json: reason ? { reason } : {} }))).finding,
  evaluate: async (envId: string): Promise<PostureSummary> => (await unwrap(await p(envId).evaluate.$post({ param: { envId } }))).posture,
  checkStack: async (envId: string, stackId: string): Promise<ComposeCheckResult> =>
    (await unwrap(await s(envId)[":stackId"].check.$post({ param: { envId, stackId } }))).result,
  checkDraft: async (envId: string, body: { composeYaml: string; env?: string; stackId?: string; name?: string }): Promise<ComposeCheckResult> =>
    (await unwrap(await s(envId).check.$post({ param: { envId }, json: body }))).result,
};

export const SEVERITY_LABEL: Record<FindingSeverity, string> = { critical: "Critical", high: "High", medium: "Medium", low: "Low" };
export const STATUS_LABEL: Record<FindingStatus, string> = { open: "Open", accepted: "Accepted", fixed: "Fixed", removed: "Removed" };

export const SEVERITY_TEXT: Record<FindingSeverity, string> = {
  critical: "text-severity-critical",
  high: "text-severity-high",
  medium: "text-severity-medium",
  low: "text-severity-low",
};
export const SEVERITY_BG: Record<FindingSeverity, string> = {
  critical: "bg-severity-critical",
  high: "bg-severity-high",
  medium: "bg-severity-medium",
  low: "bg-severity-low",
};

/** Where a finding's panel opens: the posture page, with ?finding=. */
export const findingHref = (envId: string, id: string) => `/env/${envId}/posture?finding=${id}`;
