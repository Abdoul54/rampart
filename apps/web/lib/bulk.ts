import type { BulkCounts, BulkInput, BulkItem, BulkItemResult, BulkJob, BulkOperation, BulkResult } from "@rampart/shared";
import { BULK_DISABLE_WORD, BULK_REMOVE_WORD } from "@rampart/shared";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api/client";
import { ApiRequestError, unwrap } from "./api/errors";

/** Every bulk action: Docker's run as background jobs, the others answer at once. */
export type BulkKind = BulkOperation | "findings.accept" | "users.disable" | "scans.cancel";

export type BulkResource = "containers" | "images" | "volumes" | "networks" | "findings" | "users" | "scans";

const NOUN: Record<BulkResource, { one: string; many: string }> = {
  containers: { one: "container", many: "containers" },
  images: { one: "image", many: "images" },
  volumes: { one: "volume", many: "volumes" },
  networks: { one: "network", many: "networks" },
  findings: { one: "finding", many: "findings" },
  users: { one: "user", many: "users" },
  scans: { one: "scan", many: "scans" },
};

/** "Stop", "Stopping", "Stopped", "stopped". */
const VERB: Record<string, { label: string; doing: string; did: string; done: string }> = {
  start: { label: "Start", doing: "Starting", did: "Started", done: "started" },
  stop: { label: "Stop", doing: "Stopping", did: "Stopped", done: "stopped" },
  restart: { label: "Restart", doing: "Restarting", did: "Restarted", done: "restarted" },
  remove: { label: "Remove", doing: "Removing", did: "Removed", done: "removed" },
  accept: { label: "Accept the risk of", doing: "Accepting the risk of", did: "Accepted the risk of", done: "accepted" },
  disable: { label: "Disable", doing: "Disabling", did: "Disabled", done: "disabled" },
  cancel: { label: "Cancel", doing: "Cancelling", did: "Cancelled", done: "cancelled" },
};

export function bulkWords(kind: BulkKind) {
  const [resource = "", action = ""] = kind.split(".");
  return { noun: NOUN[resource as BulkResource], verb: VERB[action]! };
}

/** "1 container", "5 containers". */
export function countOf(kind: BulkKind, n: number): string {
  const { noun } = bulkWords(kind);
  return `${n} ${n === 1 ? noun.one : noun.many}`;
}

/** "2 of 4 containers selected.": what a screen reader hears as rows are picked. */
export const selectedText = (of: BulkResource, count: number, shown: number) => `${count} of ${shown} ${shown === 1 ? NOUN[of].one : NOUN[of].many} selected.`;

/** "Stopping 5 containers". */
export const bulkDoing = (kind: BulkKind, total: number) => `${bulkWords(kind).verb.doing} ${countOf(kind, total)}`;

const dealtWith = (counts: BulkCounts) => counts.done + counts.skipped + counts.failed;

/** What came of it, in one line: a partial result never reads as a complete one. `total` when it may have been cut short. */
export function bulkOutcome(
  kind: BulkKind,
  counts: BulkCounts,
  total = dealtWith(counts),
): { type: "success" | "warning" | "error"; title: string; description: string | null } {
  const { noun, verb } = bulkWords(kind);
  const missed = total - dealtWith(counts);
  const rest = [
    counts.skipped && `${counts.skipped} skipped`,
    counts.failed && `${counts.failed} failed`,
    missed > 0 && `${missed} not reached`,
  ]
    .filter(Boolean)
    .join(", ");
  if (!rest) return { type: "success", title: `${verb.did} ${countOf(kind, total)}`, description: null };
  if (counts.done === 0) return { type: counts.failed ? "error" : "warning", title: `No ${noun.many} ${verb.done}`, description: rest };
  return { type: "warning", title: `${verb.did} ${counts.done} of ${countOf(kind, total)}`, description: rest };
}

/** "5 of 8": items dealt with, whatever came of them. */
export function bulkProgress(job: Pick<BulkJob, "total" | "counts">): string {
  return `${dealtWith(job.counts)} of ${job.total}`;
}

/** The Activity pill's few words: "Stopping 5 of 6", then "Stopped 6 containers" or "Stopped 4 of 6". */
export function bulkPill(job: Pick<BulkJob, "kind" | "status" | "counts" | "total">): string {
  const { verb } = bulkWords(job.kind);
  if (job.status === "running") return `${verb.doing} ${bulkProgress(job)}`;
  const { done } = job.counts;
  return done > 0 && done < job.total ? `${verb.did} ${done} of ${job.total}` : bulkOutcome(job.kind, job.counts, job.total).title;
}

/** Items Rampart works on at once (BULK_CONCURRENCY in the API): it takes them in order. */
export const BULK_AT_ONCE = 4;

/** The items being worked on now: the first few without a result. */
export function inFlightIds(items: readonly BulkItem[], results: readonly BulkItemResult[], atOnce = BULK_AT_ONCE): string[] {
  const done = new Set(results.map((r) => r.id));
  return items.filter((i) => !done.has(i.id)).slice(0, atOnce).map((i) => i.id);
}

/** Split a selection into what the action takes and what it leaves alone, with the reason. */
export function partition<T>(items: readonly T[], reasonOf: (item: T) => string | null): { takes: T[]; leaves: { item: T; reason: string }[] } {
  const takes: T[] = [];
  const leaves: { item: T; reason: string }[] = [];
  for (const item of items) {
    const reason = reasonOf(item);
    if (reason === null) takes.push(item);
    else leaves.push({ item, reason });
  }
  return { takes, leaves };
}

export const bulkKeys = {
  latest: (envId: string) => ["bulk", envId, "latest"] as const,
  job: (envId: string, jobId: string) => ["bulk", envId, "job", jobId] as const,
};

const b = (envId: string) => api.api.environments[":envId"].bulk;

/** The environment's latest bulk action, whoever started it: counts, no per-item results. */
export const bulkLatestQuery = (envId: string) =>
  queryOptions({
    queryKey: bulkKeys.latest(envId),
    queryFn: async (): Promise<BulkJob | null> => (await unwrap(await b(envId).$get({ param: { envId } }))).job,
    refetchInterval: (q) => (q.state.data?.status === "running" ? 1_000 : 15_000),
  });

/** The API keeps an environment's latest job only, in memory. */
export const isJobGone = (error: unknown) => error instanceof ApiRequestError && (error.status === 404 || error.status === 403);

/** One bulk action with every item's result so far; followed while it runs. */
export const bulkJobQuery = (envId: string, jobId: string) =>
  queryOptions({
    queryKey: bulkKeys.job(envId, jobId),
    queryFn: async (): Promise<BulkJob> => (await unwrap(await b(envId)[":jobId"].$get({ param: { envId, jobId } }))).job,
    refetchInterval: (q) => (isJobGone(q.state.error) || (q.state.data && q.state.data.status !== "running") ? false : 1_000),
    // Finished: it never changes, and the API may not keep it for long.
    staleTime: (q) => (q.state.data && q.state.data.status !== "running" ? Number.POSITIVE_INFINITY : 0),
    retry: (count, error) => !isJobGone(error) && count < 3,
  });

export async function startBulk(envId: string, operation: BulkOperation, { items, force }: BulkInput): Promise<BulkJob> {
  const r = b(envId);
  const param = { envId };
  const removal = { items, confirm: BULK_REMOVE_WORD } as const;
  const forced = force ? { force } : {};
  switch (operation) {
    case "containers.start":
      return (await unwrap(await r.containers.start.$post({ param, json: { items } }))).job;
    case "containers.stop":
      return (await unwrap(await r.containers.stop.$post({ param, json: { items } }))).job;
    case "containers.restart":
      return (await unwrap(await r.containers.restart.$post({ param, json: { items } }))).job;
    case "containers.remove":
      return (await unwrap(await r.containers.remove.$post({ param, json: { ...removal, ...forced } }))).job;
    case "images.remove":
      return (await unwrap(await r.images.remove.$post({ param, json: { ...removal, ...forced } }))).job;
    case "volumes.remove":
      return (await unwrap(await r.volumes.remove.$post({ param, json: removal }))).job;
    case "networks.remove":
      return (await unwrap(await r.networks.remove.$post({ param, json: removal }))).job;
  }
}

export async function acceptFindings(envId: string, body: { ids: string[]; reason: string; days: number }): Promise<BulkResult> {
  return (await unwrap(await api.api.environments[":envId"].posture.findings["bulk-accept"].$post({ param: { envId }, json: body }))).result;
}

export async function disableUsers(items: BulkItem[]): Promise<BulkResult> {
  return (await unwrap(await api.api.users["bulk-disable"].$post({ json: { items, confirm: BULK_DISABLE_WORD } }))).result;
}
