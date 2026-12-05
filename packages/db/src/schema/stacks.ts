import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { environments } from "./environments.ts";

/**
 * Compose stacks Rampart manages: only what Docker doesn't know (the file,
 * its .env, when it was deployed). Container state is always read live from
 * Docker by the compose project label (CLAUDE.md rule 2).
 */
export const stacks = sqliteTable(
  "stacks",
  {
    id: text("id").primaryKey(),
    environmentId: text("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    /** The compose project name. Lowercase only (enforced by the API), so a plain unique index is enough. */
    name: text("name").notNull(),
    composeYaml: text("compose_yaml").notNull(),
    /** The stack's .env. Write-only through the API: only variable names are returned. */
    envFile: text("env_file"),
    /** Phase 2 (Git sync). */
    gitRepo: text("git_repo"),
    gitRef: text("git_ref"),
    deployedAt: integer("deployed_at", { mode: "timestamp_ms" }),
    /** SHA-256 of the file + .env at the last successful deploy: "changed since deploy". */
    deployedHash: text("deployed_hash"),
    /** The stack's own policy; null: the environment's. A weaker one only applies with policy_override_id. */
    policyId: text("policy_id"),
    /** policy_overrides row (kind stack_policy) that allows a policy weaker than the environment's. */
    policyOverrideId: text("policy_override_id"),
    /** policy_overrides row (kind deploy): the running deploy went past a block. Cleared by the next clean deploy. */
    deployOverrideId: text("deploy_override_id"),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [uniqueIndex("stacks_env_name_unique").on(t.environmentId, t.name)],
);

export type StackRow = typeof stacks.$inferSelect;
