import type { SecretRef } from "@rampart/policy";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./auth.ts";
import { environments } from "./environments.ts";

/**
 * Posture findings: one row per environment + rule + subject. The subject is
 * `project/service` for compose containers, else the container name, never
 * the container id, so a finding (and its acceptance) survives recreates.
 * Which containers are affected right now is not stored: it comes from the
 * last live evaluation (CLAUDE.md rule 2).
 */
export const FINDING_STATUSES = ["open", "accepted", "fixed", "removed"] as const;

export const findings = sqliteTable(
  "findings",
  {
    id: text("id").primaryKey(),
    environmentId: text("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    ruleId: text("rule_id").notNull(),
    targetType: text("target_type", { enum: ["service", "container"] }).notNull(),
    /** The subject: `project/service` or the container name. */
    targetRef: text("target_ref").notNull(),
    project: text("project"),
    /** Severity of the latest violation (RP-C014 is graded). */
    severity: text("severity", { enum: ["critical", "high", "medium", "low"] }).notNull(),
    /** open | accepted | fixed (no longer violated) | removed (subject gone). */
    status: text("status", { enum: FINDING_STATUSES }).notNull(),
    /** Latest evidence: names and settings only, never env values. */
    detail: text("detail").notNull(),
    /**
     * Image rules (RP-I…): the image of the latest evidence, so one problem in
     * an image is listed once, also while its host can't be asked. null until
     * an evaluation by 0.8.1 or newer has seen it.
     */
    imageId: text("image_id"),
    /** What the container calls that image (`nginx:1.27`). */
    imageRef: text("image_ref"),
    /** RP-I004: the secrets of the latest evidence, by rule id and path. Never the secret, not even hashed. */
    secrets: text("secrets", { mode: "json" }).$type<SecretRef[]>(),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp_ms" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull(),
    statusChangedAt: integer("status_changed_at", { mode: "timestamp_ms" }).notNull(),
    /** Set while accepted. */
    acceptedBy: text("accepted_by").references(() => users.id, { onDelete: "set null" }),
    reason: text("reason"),
    acceptedUntil: integer("accepted_until", { mode: "timestamp_ms" }),
    /** RP-I004, while accepted: the secrets the acceptance was given for. Another one opens the finding again. */
    acceptedSecrets: text("accepted_secrets", { mode: "json" }).$type<SecretRef[]>(),
  },
  (t) => [
    uniqueIndex("findings_identity").on(t.environmentId, t.ruleId, t.targetRef),
    index("findings_env_status").on(t.environmentId, t.status),
  ],
);

/** Every status change of a finding. Written, never updated. */
export const findingEvents = sqliteTable(
  "finding_events",
  {
    id: text("id").primaryKey(),
    findingId: text("finding_id")
      .notNull()
      .references(() => findings.id, { onDelete: "cascade" }),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
    /** null when the finding is first opened. */
    fromStatus: text("from_status", { enum: FINDING_STATUSES }),
    toStatus: text("to_status", { enum: FINDING_STATUSES }).notNull(),
    /** null: Rampart's evaluator. */
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    reason: text("reason"),
    acceptedUntil: integer("accepted_until", { mode: "timestamp_ms" }),
  },
  (t) => [index("finding_events_finding").on(t.findingId, t.at)],
);

export type FindingRow = typeof findings.$inferSelect;
export type FindingEventRow = typeof findingEvents.$inferSelect;
