import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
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

/**
 * Output of a stack's finished compose jobs (deploy, pull, down...), so a
 * failed deploy can still be read after the job, a restart, or a page reload.
 * Lines are scrubbed of the stack's .env secrets before they are stored. The
 * API keeps only the last few per stack and caps each one's size; removing
 * the stack removes them.
 */
export const stackJobLogs = sqliteTable(
  "stack_job_logs",
  {
    /** The job's id (also in the stacks.<kind> and stacks.job_finished audit rows). */
    id: text("id").primaryKey(),
    stackId: text("stack_id")
      .notNull()
      .references(() => stacks.id, { onDelete: "cascade" }),
    environmentId: text("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    status: text("status").notNull(),
    exitCode: integer("exit_code"),
    error: text("error"),
    /** Display name at the time (the user may be renamed or removed later). */
    startedBy: text("started_by"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }).notNull(),
    /** The kept lines, newline-separated: the end of the output (where errors are). */
    output: text("output").notNull(),
    lineCount: integer("line_count").notNull(),
    /** Earlier lines that weren't kept (the in-memory cap, then the size cap). */
    droppedLines: integer("dropped_lines").notNull(),
  },
  (t) => [index("stack_job_logs_stack_started").on(t.stackId, t.startedAt)],
);

export type StackJobLogRow = typeof stackJobLogs.$inferSelect;
