import { integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./auth.ts";
import { environments } from "./environments.ts";

/**
 * One row per environment per UTC day: the posture as of the first evaluation
 * of that day. Our own history (CLAUDE.md rule 2 allows it: Docker doesn't keep
 * scores). Written once (insert-or-ignore), never updated; kept 400 days.
 */
export const postureSnapshots = sqliteTable(
  "posture_snapshots",
  {
    id: text("id").primaryKey(),
    environmentId: text("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    /** UTC day, YYYY-MM-DD. */
    day: text("day").notNull(),
    score: integer("score").notNull(),
    grade: text("grade").notNull(),
    criticalFindings: integer("critical_findings").notNull(),
    highFindings: integer("high_findings").notNull(),
    mediumFindings: integer("medium_findings").notNull(),
    lowFindings: integer("low_findings").notNull(),
    /** Distinct non-accepted critical CVE ids in in-use images; null when the scanner isn't available. */
    criticalCves: integer("critical_cves"),
    containersRunning: integer("containers_running").notNull(),
    containersTotal: integer("containers_total").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [uniqueIndex("posture_snapshots_env_day").on(t.environmentId, t.day)],
);

/** First-run checklist state, per user. Everything else on the checklist is derived. */
export const userOnboarding = sqliteTable(
  "user_onboarding",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    postureViewedAt: integer("posture_viewed_at", { mode: "timestamp_ms" }),
    dismissedAt: integer("dismissed_at", { mode: "timestamp_ms" }),
  },
  (t) => [primaryKey({ columns: [t.userId] })],
);

export type PostureSnapshotRow = typeof postureSnapshots.$inferSelect;
