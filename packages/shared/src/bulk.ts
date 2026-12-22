import { z } from "zod";
import { type ContainerSummary, containerRefSchema } from "./containers.ts";
import type { JobInfo } from "./jobs.ts";
import type { Permission } from "./rbac.ts";
import { acceptFindingSchema } from "./posture.ts";
import { type ImageSummary, imageIdSchema, networkRefSchema, type NetworkSummary, volumeNameSchema, type VolumeSummary } from "./resources.ts";

/*
 * Bulk actions. On Docker resources they run as one background job per
 * environment; each item is looked up, checked and audited on its own, and one
 * that must be left alone is skipped with a reason. The reasons are decided
 * here, so the dialog that lists them beforehand and the API agree (the API
 * decides again, from Docker, when it gets to the item).
 */

/** Items one request can take. */
export const BULK_MAX_ITEMS = 500;

export const BULK_OPERATIONS = [
  "containers.start",
  "containers.stop",
  "containers.restart",
  "containers.remove",
  "images.remove",
  "volumes.remove",
  "networks.remove",
] as const;
export type BulkOperation = (typeof BULK_OPERATIONS)[number];

/** The same permission as doing it one by one. */
export const BULK_PERMISSION = {
  "containers.start": "containers:operate",
  "containers.stop": "containers:operate",
  "containers.restart": "containers:operate",
  "containers.remove": "containers:manage",
  "images.remove": "resources:manage",
  "volumes.remove": "resources:manage",
  "networks.remove": "resources:manage",
} as const satisfies Record<BulkOperation, Permission>;

/** What to type to confirm, instead of every item's name. */
export const BULK_REMOVE_WORD = "remove";
export const BULK_DISABLE_WORD = "disable";

export interface BulkItem {
  id: string;
  /** The name shown when it was selected: an item renamed since is skipped. */
  name: string;
}

const itemsOf = (id: z.ZodType<string>) =>
  z
    .array(z.object({ id, name: z.string().min(1).max(256) }))
    .min(1, "Select at least one item")
    .max(BULK_MAX_ITEMS, `At most ${BULK_MAX_ITEMS} items at a time`)
    // Each item once, however it was sent.
    .transform((items): BulkItem[] => [...new Map(items.map((i) => [i.id, i])).values()]);

const confirmRemove = z.literal(BULK_REMOVE_WORD, `Type "${BULK_REMOVE_WORD}" to confirm`);

export const bulkContainersSchema = z.object({ items: itemsOf(containerRefSchema) });
/** `force` also takes running containers (Docker kills them first). */
export const bulkRemoveContainersSchema = z.object({ items: itemsOf(containerRefSchema), confirm: confirmRemove, force: z.boolean().optional() });
/** `force` also takes images with several tags, or used by stopped containers. */
export const bulkRemoveImagesSchema = z.object({ items: itemsOf(imageIdSchema), confirm: confirmRemove, force: z.boolean().optional() });
export const bulkRemoveVolumesSchema = z.object({ items: itemsOf(volumeNameSchema), confirm: confirmRemove });
export const bulkRemoveNetworksSchema = z.object({ items: itemsOf(networkRefSchema), confirm: confirmRemove });

/** One reason and one expiry for all of them. */
export const bulkAcceptFindingsSchema = acceptFindingSchema.extend({
  ids: z
    .array(z.string().uuid())
    .min(1, "Select at least one finding")
    .max(BULK_MAX_ITEMS, `At most ${BULK_MAX_ITEMS} findings at a time`)
    .transform((ids) => [...new Set(ids)]),
});
export type BulkAcceptFindingsInput = z.infer<typeof bulkAcceptFindingsSchema>;

/** `name` is the user's email, as it was shown. */
export const bulkDisableUsersSchema = z.object({
  items: itemsOf(z.string().min(1).max(128)),
  confirm: z.literal(BULK_DISABLE_WORD, `Type "${BULK_DISABLE_WORD}" to confirm`),
});

export interface BulkInput {
  items: BulkItem[];
  force?: boolean | undefined;
}

export type BulkItemStatus = "done" | "skipped" | "failed";

export interface BulkItemResult extends BulkItem {
  status: BulkItemStatus;
  /** Why it was skipped or failed. */
  reason: string | null;
}

export type BulkCounts = Record<BulkItemStatus, number>;

/** What came of a bulk request answered at once (findings, users). */
export interface BulkResult {
  counts: BulkCounts;
  results: BulkItemResult[];
}

/** A bulk action on Docker resources, running or finished. */
export interface BulkJob extends JobInfo<BulkOperation> {
  total: number;
  counts: BulkCounts;
  /** Items dealt with so far, in the order they were selected; null where only the counts are given. */
  results: BulkItemResult[] | null;
}

export function countResults(results: readonly Pick<BulkItemResult, "status">[]): BulkCounts {
  const counts: BulkCounts = { done: 0, skipped: 0, failed: 0 };
  for (const r of results) counts[r.status]++;
  return counts;
}

type ContainerFacts = Pick<ContainerSummary, "state" | "isSelf" | "isAgent">;

/** Why a bulk action leaves this container alone, or null when it takes it. */
export function containerSkipReason(
  operation: Extract<BulkOperation, `containers.${string}`>,
  c: ContainerFacts,
  opts: { force?: boolean | undefined } = {},
): string | null {
  if (operation === "containers.start") return c.state === "running" ? "Already running" : null;
  // Not even with force: one of these takes the dashboard or the whole environment with it.
  if (c.isSelf) return "Rampart's own container";
  if (c.isAgent) return "This environment's own agent";
  if (operation === "containers.stop" || operation === "containers.restart") {
    return c.state === "exited" || c.state === "created" || c.state === "dead" ? "Not running" : null;
  }
  if (operation === "containers.remove" && !opts.force) {
    if (c.state === "running") return "Running";
    if (c.state === "paused") return "Paused";
    if (c.state === "restarting") return "Restarting";
  }
  return null;
}

export function imageSkipReason(
  i: Pick<ImageSummary, "isSelf" | "tags" | "containers" | "runningContainers">,
  opts: { force?: boolean | undefined } = {},
): string | null {
  if (i.isSelf) return "Rampart runs on it";
  // Docker refuses this one even with force.
  if (i.runningContainers > 0) return "Used by a running container";
  if (opts.force) return null;
  if (i.containers > 0) return "Used by a stopped container";
  if (i.tags.length > 1) return `Has ${i.tags.length} tags`;
  return null;
}

const usedBy = (n: number) => `Used by ${n} container${n === 1 ? "" : "s"}`;

export function volumeSkipReason(v: Pick<VolumeSummary, "isSelf" | "containers">): string | null {
  if (v.isSelf) return "Rampart uses it";
  return v.containers > 0 ? usedBy(v.containers) : null;
}

export function networkSkipReason(n: Pick<NetworkSummary, "isSelf" | "builtIn" | "containers">): string | null {
  if (n.builtIn) return "Built into Docker";
  if (n.isSelf) return "Rampart uses it";
  return n.containers > 0 ? usedBy(n.containers) : null;
}
