import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Append-only record of every mutating request (CLAUDE.md rule 1).
 *
 * - No foreign keys: entries must outlive the users, environments and
 *   resources they mention, and a cascading delete would be an UPDATE/DELETE.
 * - UPDATE and DELETE are rejected by triggers (migration 0001), so even code
 *   that bypasses the API cannot rewrite history.
 * - `metadata` never contains request bodies; see the audit middleware.
 */
export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    userId: text("user_id"),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetRef: text("target_ref"),
    envId: text("env_id"),
    metadata: text("metadata", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    ip: text("ip"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("audit_log_created_at_idx").on(t.createdAt),
    index("audit_log_user_id_idx").on(t.userId),
    index("audit_log_action_idx").on(t.action),
  ],
);

export type AuditLogRow = typeof auditLog.$inferSelect;
export type NewAuditLogRow = typeof auditLog.$inferInsert;
