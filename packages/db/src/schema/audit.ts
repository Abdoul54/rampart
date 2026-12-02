import type { AuditOutcome } from "@bulkhead/shared";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Append-only, hash-chained record of every mutating request (CLAUDE.md rule 1).
 *
 * - No foreign keys: entries must outlive the users, environments and
 *   resources they mention, and a cascading delete would be an UPDATE/DELETE.
 * - UPDATE and DELETE are rejected by triggers (migration 0001), so even code
 *   that bypasses the API cannot rewrite history.
 * - Tamper evidence (see src/audit-chain.ts): each row stores the hash of the
 *   previous row (`prev_hash`) and its own hash over all fields. `seq` is the
 *   chain order (ids are random UUIDs; SQLite's rowid can change on VACUUM).
 *   `prev_hash` is unique, so the chain can't fork.
 * - `metadata` never contains request bodies; see the audit middleware.
 *
 * `seq`, `outcome`, `prev_hash` and `hash` are nullable only for rows written
 * before the chain existed; startup backfills them (backfillAuditChain).
 */
export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    seq: integer("seq"),
    userId: text("user_id"),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetRef: text("target_ref"),
    envId: text("env_id"),
    outcome: text("outcome").$type<AuditOutcome>(),
    metadata: text("metadata", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    ip: text("ip"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    prevHash: text("prev_hash"),
    hash: text("hash"),
  },
  (t) => [
    uniqueIndex("audit_log_seq_unique").on(t.seq),
    uniqueIndex("audit_log_prev_hash_unique").on(t.prevHash),
    index("audit_log_created_at_idx").on(t.createdAt),
    index("audit_log_user_id_idx").on(t.userId),
    index("audit_log_action_idx").on(t.action),
    index("audit_log_env_id_idx").on(t.envId),
    index("audit_log_target_ref_idx").on(t.targetRef),
    index("audit_log_outcome_idx").on(t.outcome),
  ],
);

export type AuditLogRow = typeof auditLog.$inferSelect;
export type NewAuditLogRow = typeof auditLog.$inferInsert;
