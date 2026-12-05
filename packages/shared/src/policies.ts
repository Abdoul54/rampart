import type { GateItem, GateResult, PolicyMode, PolicySpec } from "@rampart/policy";
import { z } from "zod";
import { acceptFindingSchema, type Actor } from "./posture.ts";

/**
 * Policies & gates: the API contract. The policy model itself (spec, YAML,
 * gate, strictness) lives in @rampart/policy, shared with the CLI gate.
 */

/** A reason typed to go past a policy (break-glass, or a weaker stack policy). */
export const POLICY_REASON_MIN = 20;
export const POLICY_REASON_MAX = 1000;
export const policyReasonSchema = z
  .string()
  .trim()
  .min(POLICY_REASON_MIN, `Give a reason of at least ${POLICY_REASON_MIN} characters: it's kept with the override`)
  .max(POLICY_REASON_MAX);

/** A built-in's name (baseline, strict) or a custom policy's id. */
export const policyIdSchema = z.string().trim().min(1).max(64);

/** Create or update a custom policy. The API also runs validatePolicy (rule ids, names). */
export const policySpecSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    description: z.string().trim().max(500).nullable().optional(),
    mode: z.enum(["warn", "block"]),
    block: z.object({ severities: z.array(z.enum(["critical", "high", "medium", "low"])).max(4) }).strict(),
    rules: z.record(z.string().max(16), z.enum(["block", "warn", "off"])),
    images: z.object({ unscanned: z.enum(["allow", "warn", "block"]) }).strict(),
  })
  .strict();

export const importPolicySchema = z.object({ yaml: z.string().min(1).max(64 * 1024) });

/** An environment's policy. One weaker than the current needs a reason (409 with how it's weaker otherwise). */
export const assignEnvironmentPolicySchema = z.object({ policyId: policyIdSchema, reason: policyReasonSchema.optional() });

export const deletePolicySchema = z.object({ confirmName: z.string().min(1) });

/**
 * A stack's own policy (null: follow the environment's). One weaker than the
 * environment's needs a reason; without one the API answers 409 with how it's weaker.
 */
export const assignStackPolicySchema = z.object({
  policyId: policyIdSchema.nullable(),
  reason: policyReasonSchema.optional(),
});

/**
 * What a policy would block or flag right now, in one environment: a saved
 * one (`policyId`) or a draft from the editor (`spec`, not saved). `asBlock`:
 * as if its mode were block.
 */
export const policyDryRunSchema = z
  .object({
    policyId: policyIdSchema.optional(),
    spec: policySpecSchema.optional(),
    asBlock: z.boolean().default(true),
  })
  .refine((v) => (v.policyId === undefined) !== (v.spec === undefined), { message: "Give either policyId or spec", path: ["policyId"] });

/**
 * Break-glass on deploy/redeploy (admins with policies:override): a reason,
 * and the blocking items' keys as the dialog showed them. If the server's
 * gate now blocks on anything else, it refuses (409) and shows the new list.
 */
export const deployOverrideSchema = z.object({
  reason: policyReasonSchema,
  blockingKeys: z.array(z.string().min(1).max(600)).min(1).max(500),
});

/** Accept a pre-deploy finding from the gate dialog: it becomes an accepted finding on `stack/service`. */
export const acceptGateFindingSchema = acceptFindingSchema.extend({
  ruleId: z.string().min(1).max(16),
  service: z.string().min(1).max(128),
});

export interface PolicyRef {
  id: string;
  name: string;
  mode: PolicyMode;
  builtIn: boolean;
}

export interface PolicyAssignments {
  environments: { id: string; name: string }[];
  stacks: { id: string; name: string; environmentId: string; environmentName: string }[];
}

export interface PolicyView extends PolicyRef {
  description: string | null;
  spec: PolicySpec;
  assignedTo: PolicyAssignments;
  createdAt: string | null;
  updatedAt: string | null;
  updatedBy: Actor | null;
}

export interface PolicyOverrideView {
  id: string;
  kind: "deploy" | "stack_policy";
  at: string;
  /** null: the user was deleted since. */
  by: Actor | null;
  reason: string;
  policyName: string;
  /** stack_policy: the environment's policy it's weaker than. */
  referencePolicyName: string | null;
  /** deploy: the blocking items; stack_policy: the weakenings ("RP-C001 critical: block → warn"). */
  items: GateItem[] | string[];
}

/** Which policy gates a stack, and why. */
export interface StackPolicyState {
  /** What deploys are gated by now. */
  effective: PolicyRef;
  environmentPolicy: PolicyRef;
  /** The stack's own choice; null: it follows the environment. */
  stackPolicy: PolicyRef | null;
  /** How the stack's policy is weaker than the environment's (empty when it isn't). */
  weaker: string[];
  /**
   * A weaker stack policy whose reason no longer matches (either policy changed
   * since): it is *not* applied, the environment's is, until an admin gives a new reason.
   */
  needsReason: boolean;
  /** The reason a weaker stack policy is in force (banner until it's removed). */
  policyOverride: PolicyOverrideView | null;
  /** Break-glass on the running deploy (banner until the next clean deploy). */
  deployOverride: PolicyOverrideView | null;
}

export interface DryRunStack {
  id: string;
  name: string;
  /** null: the stack's file couldn't be checked (invalid YAML…). */
  gate: GateResult | null;
  error: string | null;
}

export interface DryRunSubject {
  subject: string;
  /** The open findings the policy would flag (blocking items only). */
  items: GateItem[];
}

export interface PolicyDryRun {
  policy: PolicyRef;
  asMode: PolicyMode;
  environment: { id: string; name: string };
  /** Each managed stack, as if deployed now (its own stack policy is ignored: this is the policy under test). */
  stacks: DryRunStack[];
  /** Running containers that would be flagged. */
  subjects: DryRunSubject[];
  counts: { stacksBlocked: number; subjectsFlagged: number; findingsFlagged: number };
  evaluatedAt: string | null;
}
