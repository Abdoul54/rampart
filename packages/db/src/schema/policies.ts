import type { GateItem, PolicySpec } from "@rampart/policy";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./auth.ts";

/**
 * Custom policies. The built-ins (baseline, strict) are not rows: they ship
 * with Rampart and change only with a release. Assignments
 * (environments.policy_id, stacks.policy_id) hold either a built-in's name or
 * a row's id, so there is no foreign key: the API validates them and refuses
 * to delete a policy that is still assigned.
 */
export const policies = sqliteTable(
  "policies",
  {
    id: text("id").primaryKey(),
    /** Same as spec.name; unique, and never a built-in's name. */
    name: text("name").notNull(),
    spec: text("spec", { mode: "json" }).$type<PolicySpec>().notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [uniqueIndex("policies_name_unique").on(t.name)],
);

export const POLICY_OVERRIDE_KINDS = ["deploy", "stack_policy"] as const;
export type PolicyOverrideKind = (typeof POLICY_OVERRIDE_KINDS)[number];

/**
 * Every time an admin went past a policy, with their reason. Written, never
 * updated or deleted (triggers refuse both); kept when the stack or environment is
 * deleted, like the audit log.
 * - deploy: break-glass, a deploy the gate blocked (the blocking items).
 * - stack_policy: a stack policy weaker than its environment's (how it's weaker).
 * The stack points at the one in force (stacks.deploy_override_id,
 * stacks.policy_override_id) until a clean deploy or a policy change ends it.
 */
export const policyOverrides = sqliteTable(
  "policy_overrides",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: POLICY_OVERRIDE_KINDS }).notNull(),
    environmentId: text("environment_id").notNull(),
    stackId: text("stack_id").notNull(),
    stackName: text("stack_name").notNull(),
    /** No foreign key: deleting a user must not rewrite these rows (as in the audit log). */
    userId: text("user_id"),
    reason: text("reason").notNull(),
    /** The policy that was bypassed (deploy) or chosen (stack_policy), with its fingerprint then. */
    policyId: text("policy_id").notNull(),
    policyName: text("policy_name").notNull(),
    policyFingerprint: text("policy_fingerprint").notNull(),
    /** stack_policy: the environment's policy it's weaker than. */
    referencePolicyId: text("reference_policy_id"),
    referencePolicyName: text("reference_policy_name"),
    referenceFingerprint: text("reference_fingerprint"),
    /** deploy: the blocking items; stack_policy: the weakenings, one line each. */
    items: text("items", { mode: "json" }).$type<GateItem[] | string[]>().notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("policy_overrides_stack").on(t.stackId, t.createdAt)],
);

export type PolicyRow = typeof policies.$inferSelect;
export type PolicyOverrideRow = typeof policyOverrides.$inferSelect;
