import type { Db } from "@rampart/db";
import { type BulkItem, type BulkItemResult, type BulkResult, countResults } from "@rampart/shared";
import { AppError } from "../../lib/errors.ts";
import { writeAudit } from "../audit/service.ts";

export interface BulkActor {
  id: string;
  name: string | null;
  ip: string | null;
}

/** What came of one item, with the HTTP status the single action would have answered. */
export interface ItemOutcome {
  status: BulkItemResult["status"];
  reason: string | null;
  code: number;
}

export const skipped = (reason: string, code = 409): ItemOutcome => ({ status: "skipped", reason, code });
export const DONE: ItemOutcome = { status: "done", reason: null, code: 200 };

/** An error while acting on one item: gone and read-only are skips, the rest failures. */
export function outcomeOfError(error: unknown, action: string): ItemOutcome {
  if (!(error instanceof AppError)) {
    console.error("[bulk] unexpected error during %s", action, error);
    return { status: "failed", reason: "Unexpected error", code: 500 };
  }
  if (error.status === 404) return skipped("No longer there", 404);
  if (error.code === "agent_read_only") return skipped("This agent is read-only", 403);
  return { status: "failed", reason: error.message, code: error.status };
}

export interface ItemAudit {
  /** The single action's name: "who stopped web?" has one answer to look for. */
  action: string;
  targetType: string;
  targetRef: string;
  envId: string | null;
  actor: BulkActor;
  /** Shared by every item of one bulk action. */
  bulk: string;
  metadata: Record<string, unknown>;
}

/** One audit row per item, skipped ones included. */
export function auditItem(db: Db, row: ItemAudit, outcome: ItemOutcome, now: Date): void {
  try {
    writeAudit(
      db,
      {
        action: row.action,
        userId: row.actor.id,
        targetType: row.targetType,
        targetRef: row.targetRef,
        envId: row.envId,
        ip: row.actor.ip,
        metadata: {
          ...row.metadata,
          bulk: row.bulk,
          ...(outcome.status === "skipped" ? { skipped: true } : {}),
          ...(outcome.reason ? { reason: outcome.reason } : {}),
          status: outcome.code,
          outcome: outcome.code < 400 ? "success" : "failure",
        },
      },
      now,
    );
  } catch (error) {
    // Like the audit middleware: it has happened, so say it loudly and carry on.
    console.error("[audit] FAILED to write audit row for %s (bulk %s)", row.action, row.bulk, error);
  }
}

/**
 * A bulk action on rows of our own (findings, users): in turn, within the
 * request. `each` changes one item, or says why it is left alone.
 */
export function bulkNow<T>(
  items: readonly T[],
  opts: {
    db: Db;
    bulk: string;
    action: string;
    targetType: string;
    envId: string | null;
    actor: BulkActor;
    now: () => Date;
    itemOf: (item: T) => BulkItem;
    each: (item: T) => { skip?: string; code?: number; metadata: Record<string, unknown> };
    /** Said about an item whatever comes of it. */
    metadata?: (item: T) => Record<string, unknown>;
  },
): BulkResult {
  const results = items.map((entry): BulkItemResult => {
    const item = opts.itemOf(entry);
    let outcome = DONE;
    let metadata = opts.metadata?.(entry) ?? {};
    try {
      const result = opts.each(entry);
      metadata = { ...metadata, ...result.metadata };
      if (result.skip) outcome = skipped(result.skip, result.code);
    } catch (error) {
      outcome = outcomeOfError(error, opts.action);
    }
    auditItem(
      opts.db,
      { action: opts.action, targetType: opts.targetType, targetRef: item.id, envId: opts.envId, actor: opts.actor, bulk: opts.bulk, metadata },
      outcome,
      opts.now(),
    );
    return { ...item, status: outcome.status, reason: outcome.reason };
  });
  return { counts: countResults(results), results };
}
