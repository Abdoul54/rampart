import { type AuditActor, type AuditEntryView, type AuditOutcome, type AuditVerifyResult, currentRuleId } from "@rampart/shared";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { api } from "./api/client";
import { unwrap } from "./api/errors";
import { jobLogHref } from "./stacks";

/** Filters as they live in the URL (dates as yyyy-mm-dd, local time). */
export interface AuditUrlFilters {
  actor?: string;
  action?: string;
  target?: string;
  targetName?: string;
  targetType?: string;
  env?: string;
  outcome?: AuditOutcome;
  from?: string;
  to?: string;
}

export const AUDIT_FILTER_KEYS = ["actor", "action", "target", "targetName", "targetType", "env", "outcome", "from", "to"] as const;

/** URL filters -> API query (dates become the start/end of the local day, as ISO). */
export function toApiQuery(f: AuditUrlFilters): Record<string, string> {
  const q: Record<string, string> = {};
  for (const [k, v] of Object.entries(f)) {
    if (!v) continue;
    if (k === "from") q.from = new Date(`${v}T00:00:00`).toISOString();
    else if (k === "to") q.to = new Date(`${v}T23:59:59.999`).toISOString();
    else q[k] = v;
  }
  return q;
}

export const auditKeys = {
  all: ["audit"] as const,
  list: (f: AuditUrlFilters, limit: number) => [...auditKeys.all, "list", f, limit] as const,
  actors: () => [...auditKeys.all, "actors"] as const,
};

async function fetchPage(f: AuditUrlFilters, limit: number, cursor?: number) {
  const query = { ...toApiQuery(f), limit: String(limit), ...(cursor ? { cursor: String(cursor) } : {}) };
  const page = await unwrap(await api.api.audit.$get({ query } as never));
  return page as unknown as { entries: AuditEntryView[]; nextCursor: number | null };
}

export const auditListQuery = (f: AuditUrlFilters, limit = 50) =>
  infiniteQueryOptions({
    queryKey: auditKeys.list(f, limit),
    queryFn: ({ pageParam }) => fetchPage(f, limit, pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: 30_000,
  });

/** A single page, for small embedded panels (recent activity, container activity). */
export const auditRecentQuery = (f: AuditUrlFilters, limit: number) =>
  queryOptions({
    queryKey: [...auditKeys.list(f, limit), "first"] as const,
    queryFn: () => fetchPage(f, limit),
    refetchInterval: 15_000,
  });

export const auditActorsQuery = () =>
  queryOptions({
    queryKey: auditKeys.actors(),
    queryFn: async () => (await unwrap(await api.api.audit.actors.$get())).actors,
    staleTime: 60_000,
  });

export async function verifyAudit(): Promise<AuditVerifyResult> {
  return (await unwrap(await api.api.audit.verify.$post())).result as AuditVerifyResult;
}

export function exportUrl(f: AuditUrlFilters, format: "csv" | "json"): string {
  return `/api/audit/export?${new URLSearchParams({ ...toApiQuery(f), format })}`;
}

export const OUTCOME_LABEL: Record<AuditOutcome, string> = {
  success: "Success",
  denied: "Denied",
  error: "Error",
};

export const BROKEN_REASON: Record<Extract<AuditVerifyResult, { ok: false }>["brokenAt"]["reason"], string> = {
  hash_mismatch: "the row's contents don't match its hash (edited)",
  prev_hash_mismatch: "it doesn't link to the previous row (a row was edited or replaced)",
  sequence_gap: "rows are missing before it (deleted)",
  unhashed: "it was never hashed",
};

export function actorLabel(actor: AuditActor): string {
  if (actor.kind === "user") return actor.name ?? actor.email ?? actor.id.slice(0, 8);
  if (actor.kind === "cli") return actor.osUser ? `cli (${actor.osUser})` : "cli";
  if (actor.kind === "system") return "Rampart";
  return "Anonymous";
}

/** "container shop-web-1" style target text. */
export function targetLabel(e: Pick<AuditEntryView, "targetType" | "targetRef" | "metadata">): string | null {
  if (!e.targetType && !e.targetRef) return null;
  // Findings: "finding RP-C001 shop/web" rather than a uuid. Rows written before
  // the rename say BH-C001: shown with the current id (the row itself is unchanged).
  if (e.targetType === "finding" && typeof e.metadata.ruleId === "string") {
    return ["finding", currentRuleId(e.metadata.ruleId), typeof e.metadata.subject === "string" ? e.metadata.subject : null].filter(Boolean).join(" ");
  }
  const name = typeof e.metadata.name === "string" ? e.metadata.name : null;
  const ref = name ?? (e.targetRef && e.targetRef.length > 24 ? e.targetRef.slice(0, 12) : e.targetRef);
  return [e.targetType, ref].filter(Boolean).join(" ");
}

/** The rule id an audit row was written with, when it predates the rename (BH-…), else null. */
export function legacyRuleId(e: Pick<AuditEntryView, "metadata">): string | null {
  const id = e.metadata.ruleId;
  return typeof id === "string" && currentRuleId(id) !== id ? id : null;
}

/** Audit rows of stack jobs (the start and stacks.job_finished) carry the job's id. */
const STACK_JOB_ACTIONS = new Set(["stacks.deploy", "stacks.redeploy", "stacks.pull", "stacks.stop", "stacks.start", "stacks.down", "stacks.job_finished"]);

/** Link to the kept output of the stack job an audit row records, if it records one. */
export function auditJobLogHref(entry: AuditEntryView): string | null {
  const jobId = entry.metadata.jobId;
  if (!STACK_JOB_ACTIONS.has(entry.action) || entry.targetType !== "stack" || !entry.envId || !entry.targetRef) return null;
  return typeof jobId === "string" && jobId ? jobLogHref(entry.envId, entry.targetRef, jobId) : null;
}
