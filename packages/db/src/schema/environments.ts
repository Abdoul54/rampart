import type { EnvironmentStatus, EnvironmentType } from "@rampart/shared";
import { sql } from "drizzle-orm";
import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Docker hosts Rampart connects to. Only connection config and liveness live
 * here; host details are queried live from Docker (CLAUDE.md rule 2).
 */
export const environments = sqliteTable(
  "environments",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    type: text("type").$type<EnvironmentType>().notNull().default("local"),
    /** Normalised: unix:///path or tcp://host:port. Never returned to non-admins. */
    endpoint: text("endpoint").notNull(),
    status: text("status").$type<EnvironmentStatus>().notNull().default("unknown"),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
    /** The policy deploys here are gated by: a built-in's name or a policies.id. */
    policyId: text("policy_id").notNull().default("baseline"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  // Names are typed to confirm deletion: keep them unique regardless of case.
  (t) => [uniqueIndex("environments_name_unique").on(sql`lower(${t.name})`)],
);

export type EnvironmentRow = typeof environments.$inferSelect;
