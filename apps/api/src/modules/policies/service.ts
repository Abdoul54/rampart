import { randomUUID } from "node:crypto";
import { and, type Db, desc, eq, inArray, type PolicyOverrideRow, type PolicyRow, schema, type StackRow } from "@rampart/db";
import {
  BUILTIN_POLICY_IDS,
  builtinPolicy,
  DEFAULT_POLICY_ID,
  describeWeakenings,
  type GateItem,
  parsePolicyYaml,
  type PolicySpec,
  policyFingerprint,
  policyToYaml,
  STRICT,
  validatePolicy,
  weakerThan,
} from "@rampart/policy";
import type { Actor, PolicyAssignments, PolicyOverrideView, PolicyRef, PolicyView, StackPolicyState } from "@rampart/shared";
import { AppError, errors } from "../../lib/errors.ts";
import type { NotificationFact } from "../notifications/facts.ts";
import type { EnvironmentService } from "../environments/service.ts";

/**
 * Policies (built-in and custom), which one gates what, and the trail of
 * every time someone went past one.
 *
 * Effective policy of a stack: its own if it is at least as strict as its
 * environment's; a weaker one only while an override row (kind stack_policy)
 * matches both policies as they are now (ids and fingerprints). Any change to
 * either policy invalidates the reason: the environment's applies again until
 * an admin gives a new one. A policy id that doesn't resolve (it shouldn't:
 * deleting an assigned policy is refused) falls back to strict, never to less.
 */

export interface ResolvedPolicy {
  ref: PolicyRef;
  spec: PolicySpec;
}

export interface PolicyActor {
  id: string;
}

export interface StackPolicyResolution {
  state: StackPolicyState;
  effective: ResolvedPolicy;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

function refOf(id: string, spec: PolicySpec, builtIn: boolean): PolicyRef {
  return { id, name: spec.name, mode: spec.mode, builtIn };
}

export class PolicyService {
  readonly #db: Db;
  readonly #environments: EnvironmentService;
  readonly #now: () => Date;
  /** Weaker policies (notifications). */
  notify: (fact: NotificationFact) => void = () => {};

  constructor(deps: { db: Db; environments: EnvironmentService; now?: () => Date }) {
    this.#db = deps.db;
    this.#environments = deps.environments;
    this.#now = deps.now ?? (() => new Date());
  }

  // ------------------------------------------------------------ policies

  #row(id: string): PolicyRow | undefined {
    return this.#db.select().from(schema.policies).where(eq(schema.policies.id, id)).get();
  }

  /** A policy by id; null when there is none. */
  find(id: string): ResolvedPolicy | null {
    const builtin = builtinPolicy(id);
    if (builtin) return { ref: refOf(id, builtin, true), spec: builtin };
    const row = this.#row(id);
    return row ? { ref: refOf(row.id, row.spec, false), spec: row.spec } : null;
  }

  require(id: string): ResolvedPolicy {
    const found = this.find(id);
    if (!found) throw errors.notFound("Policy not found");
    return found;
  }

  /** For gating: never fails, never weaker than strict when an assignment is dangling. */
  #resolve(id: string): ResolvedPolicy {
    return this.find(id) ?? { ref: refOf("strict", STRICT, true), spec: STRICT };
  }

  #actors(ids: (string | null | undefined)[]): Map<string, Actor> {
    const wanted = [...new Set(ids.filter((id): id is string => !!id))];
    if (!wanted.length) return new Map();
    const rows = this.#db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, wanted)).all();
    return new Map(rows.map((u) => [u.id, u]));
  }

  assignments(id: string): PolicyAssignments {
    const envs = this.#db.select({ id: schema.environments.id, name: schema.environments.name }).from(schema.environments).where(eq(schema.environments.policyId, id)).all();
    const stacks = this.#db
      .select({ id: schema.stacks.id, name: schema.stacks.name, environmentId: schema.stacks.environmentId, environmentName: schema.environments.name })
      .from(schema.stacks)
      .innerJoin(schema.environments, eq(schema.environments.id, schema.stacks.environmentId))
      .where(eq(schema.stacks.policyId, id))
      .all();
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    return { environments: envs.sort(byName), stacks: stacks.sort(byName) };
  }

  #view(id: string, spec: PolicySpec, row: PolicyRow | null): PolicyView {
    const actors = this.#actors([row?.updatedBy]);
    return {
      ...refOf(id, spec, row === null),
      description: spec.description,
      spec,
      assignedTo: this.assignments(id),
      createdAt: iso(row?.createdAt),
      updatedAt: iso(row?.updatedAt),
      updatedBy: row?.updatedBy ? (actors.get(row.updatedBy) ?? { id: row.updatedBy, name: "Deleted user" }) : null,
    };
  }

  list(): PolicyView[] {
    const builtins = BUILTIN_POLICY_IDS.map((id) => this.#view(id, builtinPolicy(id) as PolicySpec, null));
    const rows = this.#db.select().from(schema.policies).all().sort((a, b) => a.name.localeCompare(b.name));
    return [...builtins, ...rows.map((r) => this.#view(r.id, r.spec, r))];
  }

  view(id: string): PolicyView {
    const builtin = builtinPolicy(id);
    if (builtin) return this.#view(id, builtin, null);
    const row = this.#row(id);
    if (!row) throw errors.notFound("Policy not found");
    return this.#view(row.id, row.spec, row);
  }

  exportYaml(id: string): { name: string; yaml: string } {
    const { spec } = this.require(id);
    return { name: spec.name, yaml: policyToYaml(spec) };
  }

  /** An unsaved policy from the editor, for a dry run: validated like a save, never stored. */
  draft(input: unknown): ResolvedPolicy {
    const result = validatePolicy({ apiVersion: "rampart/v1", kind: "Policy", ...(input as object) });
    if (!result.ok) throw errors.validation(result.errors.map((message) => ({ path: "policy", message })));
    return { ref: { id: "draft", name: result.policy.name, mode: result.policy.mode, builtIn: false }, spec: result.policy };
  }

  /** validatePolicy plus what only the server knows (names in use, built-ins). */
  #checked(input: unknown, opts: { exceptId?: string } = {}): PolicySpec {
    const result = validatePolicy({ apiVersion: "rampart/v1", kind: "Policy", ...(input as object) });
    if (!result.ok) throw errors.validation(result.errors.map((message) => ({ path: "policy", message })));
    return this.#nameFree(result.policy, opts);
  }

  #nameFree(spec: PolicySpec, opts: { exceptId?: string } = {}): PolicySpec {
    if (BUILTIN_POLICY_IDS.includes(spec.name)) throw errors.conflict(`"${spec.name}" is a built-in policy's name: choose another`);
    const clash = this.#db.select({ id: schema.policies.id }).from(schema.policies).where(eq(schema.policies.name, spec.name)).get();
    if (clash && clash.id !== opts.exceptId) throw errors.conflict(`A policy named "${spec.name}" already exists`);
    return spec;
  }

  create(input: unknown, actor: PolicyActor): PolicyView {
    const spec = this.#checked(input);
    return this.#insert(spec, actor);
  }

  importYaml(yaml: string, actor: PolicyActor): PolicyView {
    const parsed = parsePolicyYaml(yaml);
    if (!parsed.ok) throw errors.validation(parsed.errors.map((message) => ({ path: "yaml", message })));
    return this.#insert(this.#nameFree(parsed.policy), actor);
  }

  #insert(spec: PolicySpec, actor: PolicyActor): PolicyView {
    const now = this.#now();
    const row: PolicyRow = { id: randomUUID(), name: spec.name, spec, createdBy: actor.id, updatedBy: actor.id, createdAt: now, updatedAt: now };
    this.#db.insert(schema.policies).values(row).run();
    return this.#view(row.id, spec, row);
  }

  /** Built-ins are read-only. Returns how the edit weakens the policy (for the audit log). */
  update(id: string, input: unknown, actor: PolicyActor): { policy: PolicyView; weakened: string[]; before: PolicySpec } {
    if (builtinPolicy(id)) throw errors.forbidden("Built-in policies are read-only: duplicate it to make your own");
    const row = this.#row(id);
    if (!row) throw errors.notFound("Policy not found");
    const spec = this.#checked(input, { exceptId: id });
    const updatedAt = this.#now();
    this.#db.update(schema.policies).set({ name: spec.name, spec, updatedBy: actor.id, updatedAt }).where(eq(schema.policies.id, id)).run();
    const next = { ...row, name: spec.name, spec, updatedBy: actor.id, updatedAt };
    const weakened = describeWeakenings(weakerThan(spec, row.spec));
    if (weakened.length) this.notify({ type: "policy.weakened", target: { kind: "policy", policyId: id, policyName: spec.name }, weakened, reason: null, actorId: actor.id || null });
    return { policy: this.#view(id, spec, next), weakened, before: row.spec };
  }

  remove(id: string, confirmName: string): PolicySpec {
    if (builtinPolicy(id)) throw errors.forbidden("Built-in policies can't be deleted");
    const row = this.#row(id);
    if (!row) throw errors.notFound("Policy not found");
    if (confirmName !== row.name) throw errors.badRequest("Type the policy's name to confirm");
    const used = this.assignments(id);
    if (used.environments.length || used.stacks.length) {
      const where = [...used.environments.map((e) => `environment ${e.name}`), ...used.stacks.map((s) => `stack ${s.environmentName}/${s.name}`)];
      throw errors.conflict(`The policy is still assigned (${where.join(", ")}): assign another policy there first`);
    }
    this.#db.delete(schema.policies).where(eq(schema.policies.id, id)).run();
    return row.spec;
  }

  // ------------------------------------------------------------ assignment

  environmentPolicy(envId: string): ResolvedPolicy {
    const env = this.#environments.require(envId);
    return this.#resolve(env.policyId);
  }

  /**
   * Set an environment's policy. A weaker one (than the current) needs a
   * reason, like a weaker stack policy: it's recorded in the audit log.
   */
  assignEnvironment(envId: string, policyId: string, reason: string | undefined, actor?: PolicyActor): { from: ResolvedPolicy; to: ResolvedPolicy; weakened: string[] } {
    const from = this.environmentPolicy(envId);
    const to = this.require(policyId);
    const weakened = describeWeakenings(weakerThan(to.spec, from.spec));
    if (weakened.length && !reason) throw weakerError(`${to.spec.name} is weaker than ${from.spec.name}, the environment's policy now`, weakened);
    this.#db.update(schema.environments).set({ policyId: to.ref.id, updatedAt: this.#now() }).where(eq(schema.environments.id, envId)).run();
    if (weakened.length) {
      this.notify({ type: "policy.weakened", target: { kind: "environment", envId, from: from.spec.name, to: to.spec.name }, weakened, reason: reason ?? null, actorId: actor?.id || null });
    }
    return { from, to, weakened };
  }

  #overrideRow(id: string | null): PolicyOverrideRow | null {
    if (!id) return null;
    return this.#db.select().from(schema.policyOverrides).where(eq(schema.policyOverrides.id, id)).get() ?? null;
  }

  overrideView(row: PolicyOverrideRow | null, actors?: Map<string, Actor>): PolicyOverrideView | null {
    if (!row) return null;
    const names = actors ?? this.#actors([row.userId]);
    return {
      id: row.id,
      kind: row.kind,
      at: row.createdAt.toISOString(),
      by: row.userId ? (names.get(row.userId) ?? { id: row.userId, name: "Deleted user" }) : null,
      reason: row.reason,
      policyName: row.policyName,
      referencePolicyName: row.referencePolicyName,
      items: row.items,
    };
  }

  /** Which policy gates this stack, why, and the overrides in force. */
  stackPolicy(stack: StackRow): StackPolicyResolution {
    const envPolicy = this.environmentPolicy(stack.environmentId);
    const own = stack.policyId ? this.#resolve(stack.policyId) : null;
    const weaker = own ? describeWeakenings(weakerThan(own.spec, envPolicy.spec)) : [];
    const reasonRow = this.#overrideRow(stack.policyOverrideId);
    const reasonHolds =
      reasonRow !== null &&
      own !== null &&
      reasonRow.kind === "stack_policy" &&
      reasonRow.policyId === own.ref.id &&
      reasonRow.policyFingerprint === policyFingerprint(own.spec) &&
      reasonRow.referencePolicyId === envPolicy.ref.id &&
      reasonRow.referenceFingerprint === policyFingerprint(envPolicy.spec);
    const applies = own !== null && (weaker.length === 0 || reasonHolds);
    const effective = applies && own ? own : envPolicy;
    const deployRow = this.#overrideRow(stack.deployOverrideId);
    const actors = this.#actors([reasonRow?.userId, deployRow?.userId]);
    return {
      effective,
      state: {
        effective: effective.ref,
        environmentPolicy: envPolicy.ref,
        stackPolicy: own?.ref ?? null,
        weaker,
        needsReason: own !== null && weaker.length > 0 && !reasonHolds,
        policyOverride: weaker.length > 0 && reasonHolds ? this.overrideView(reasonRow, actors) : null,
        deployOverride: this.overrideView(deployRow, actors),
      },
    };
  }

  /** The policy for a running subject: its Rampart stack's (by compose project), else the environment's. */
  policyForProject(envId: string, project: string | null): ResolvedPolicy {
    if (project) {
      const stack = this.#db
        .select()
        .from(schema.stacks)
        .where(and(eq(schema.stacks.environmentId, envId), eq(schema.stacks.name, project)))
        .get();
      if (stack) return this.stackPolicy(stack).effective;
    }
    return this.environmentPolicy(envId);
  }

  /**
   * Set a stack's own policy (null: follow the environment). A weaker one
   * than the environment's needs a reason: an override row the stack points
   * at, shown on the stack page until the policy is removed.
   */
  assignStack(stack: StackRow, policyId: string | null, reason: string | undefined, actor: PolicyActor): { state: StackPolicyState; weakened: string[]; overrideId: string | null } {
    const envPolicy = this.environmentPolicy(stack.environmentId);
    const own = policyId ? this.require(policyId) : null;
    const weakenings = own ? weakerThan(own.spec, envPolicy.spec) : [];
    const weakened = describeWeakenings(weakenings);
    if (weakened.length && !reason) {
      throw weakerError(`${own?.spec.name} is weaker than ${envPolicy.spec.name}, this environment's policy`, weakened);
    }
    let overrideId: string | null = null;
    this.#db.transaction((tx) => {
      if (weakened.length && own && reason) {
        overrideId = randomUUID();
        tx.insert(schema.policyOverrides)
          .values({
            id: overrideId,
            kind: "stack_policy",
            environmentId: stack.environmentId,
            stackId: stack.id,
            stackName: stack.name,
            userId: actor.id,
            reason,
            policyId: own.ref.id,
            policyName: own.spec.name,
            policyFingerprint: policyFingerprint(own.spec),
            referencePolicyId: envPolicy.ref.id,
            referencePolicyName: envPolicy.spec.name,
            referenceFingerprint: policyFingerprint(envPolicy.spec),
            items: weakened,
            createdAt: this.#now(),
          })
          .run();
      }
      tx.update(schema.stacks)
        .set({ policyId: own?.ref.id ?? null, policyOverrideId: overrideId })
        .where(eq(schema.stacks.id, stack.id))
        .run();
    });
    const updated = { ...stack, policyId: own?.ref.id ?? null, policyOverrideId: overrideId };
    if (weakened.length && own) {
      this.notify({
        type: "policy.weakened",
        target: { kind: "stack", envId: stack.environmentId, stackId: stack.id, stackName: stack.name, to: own.spec.name, reference: envPolicy.spec.name },
        weakened,
        reason: reason ?? null,
        actorId: actor.id || null,
      });
    }
    return { state: this.stackPolicy(updated).state, weakened, overrideId };
  }

  /** Break-glass on a deploy: the row (written when the job starts) and the stack's pointer (set when it succeeds). */
  recordDeployOverride(stack: StackRow, policy: ResolvedPolicy, reason: string, items: GateItem[], actor: PolicyActor): string {
    const id = randomUUID();
    this.#db
      .insert(schema.policyOverrides)
      .values({
        id,
        kind: "deploy",
        environmentId: stack.environmentId,
        stackId: stack.id,
        stackName: stack.name,
        userId: actor.id,
        reason,
        policyId: policy.ref.id,
        policyName: policy.spec.name,
        policyFingerprint: policyFingerprint(policy.spec),
        referencePolicyId: null,
        referencePolicyName: null,
        referenceFingerprint: null,
        items,
        createdAt: this.#now(),
      })
      .run();
    return id;
  }

  /** After a deploy succeeds: the override it ran under, or null for a clean deploy (which ends the previous one). */
  setDeployOverride(stackId: string, overrideId: string | null): void {
    this.#db.update(schema.stacks).set({ deployOverrideId: overrideId }).where(eq(schema.stacks.id, stackId)).run();
  }

  /** A stack's override history, newest first. */
  history(stackId: string, limit = 20): PolicyOverrideView[] {
    const rows = this.#db.select().from(schema.policyOverrides).where(eq(schema.policyOverrides.stackId, stackId)).orderBy(desc(schema.policyOverrides.createdAt)).limit(limit).all();
    const actors = this.#actors(rows.map((r) => r.userId));
    return rows.map((r) => this.overrideView(r, actors) as PolicyOverrideView);
  }

  static readonly DEFAULT = DEFAULT_POLICY_ID;
}

/** 409 listing how the policy is weaker; the UI asks for a reason and sends it again. */
function weakerError(message: string, weakened: string[]): AppError {
  return new AppError(409, "conflict", `${message}: give a reason to go ahead`, weakened.map((w) => ({ path: "weaker", message: w })));
}
