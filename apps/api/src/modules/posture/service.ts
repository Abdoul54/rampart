import { randomUUID } from "node:crypto";
import { and, type Db, eq, type FindingRow, inArray, schema } from "@rampart/db";
import {
  BASELINE,
  blocks,
  type ContainerInspect,
  documentedException,
  environmentScore,
  exceptionFields as policyExceptionFields,
  RULES_BY_ID,
  SECRET_RULE_ID,
  type SecretRef,
  secretRefs,
  SEVERITIES,
  scoreFindings,
  subjectOf,
} from "@rampart/policy";
import {
  type AcceptFindingInput,
  type Actor,
  type BulkAcceptFindingsInput,
  type BulkResult,
  countGroups,
  type Finding,
  type FindingDetail,
  type FindingSeverity,
  type FindingStatus,
  type FindingsResponse,
  groupFindings,
  imageUsers,
  type PostureSummary,
  type ScoreSummary,
  type SubjectScore,
} from "@rampart/shared";
import { z } from "zod";
import { mapDockerError } from "../../lib/docker-call.ts";
import { errors } from "../../lib/errors.ts";
import { type BulkActor, bulkNow } from "../bulk/items.ts";
import type { DockerClients } from "../environments/docker.ts";
import { withTimeout } from "../environments/docker.ts";
import type { EnvironmentService } from "../environments/service.ts";
import type { ResolvedPolicy } from "../policies/service.ts";
import type { EnvironmentState, PostureEvaluator, SubjectState } from "./evaluator.ts";

const DAY_MS = 86_400_000;
const TOP_COUNT = 4;
const STATUS_ORDER: FindingStatus[] = ["open", "accepted", "fixed", "removed"];

export type FindingsQuery = {
  severity?: FindingSeverity[] | undefined;
  status?: FindingStatus[] | undefined;
  rule?: string | undefined;
  stack?: string | undefined;
  container?: string | undefined;
};

export interface PostureActor {
  id: string;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Documented exceptions on Rampart's own containers: the subject's *verified* component says which part, its findings whether it mounts the socket. */
function documented(subject: SubjectState | undefined, ruleId: string) {
  return documentedException(ruleId, subject?.component ?? null, { directSocket: subject?.violations.has("RP-C002") ?? false });
}

/** Resolves the effective policy of a finding's subject (by compose project); cached per call. */
type PolicyLookup = (project: string | null) => ResolvedPolicy;

function sortFindings<T extends { severity: FindingSeverity; status: FindingStatus; firstSeenAt: string }>(list: T[]): T[] {
  return list.sort(
    (a, b) =>
      SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
      STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) ||
      a.firstSeenAt.localeCompare(b.firstSeenAt),
  );
}

function scoreOf(rows: FindingRow[]): ScoreSummary {
  return scoreFindings(rows.filter((r) => r.status === "open").map((r) => r.severity));
}

/** Reads, scores and risk acceptance. Evaluation itself is the evaluator's job. */
export class PostureService {
  readonly #db: Db;
  readonly #environments: EnvironmentService;
  readonly #clients: DockerClients;
  readonly evaluator: PostureEvaluator;
  readonly #now: () => Date;
  /**
   * The effective policy for a subject: its Rampart stack's, else the
   * environment's (set by the policies module). Baseline until then.
   */
  policyFor: (envId: string, project: string | null) => ResolvedPolicy = () => ({
    ref: { id: "baseline", name: "baseline", mode: "warn", builtIn: true },
    spec: BASELINE,
  });

  constructor(deps: { db: Db; environments: EnvironmentService; clients: DockerClients; evaluator: PostureEvaluator; now?: () => Date }) {
    this.#db = deps.db;
    this.#environments = deps.environments;
    this.#clients = deps.clients;
    this.evaluator = deps.evaluator;
    this.#now = deps.now ?? (() => new Date());
  }

  #rows(envId: string): FindingRow[] {
    return this.#db.select().from(schema.findings).where(eq(schema.findings.environmentId, envId)).all();
  }

  #actors(ids: (string | null)[]): Map<string, Actor> {
    const wanted = [...new Set(ids.filter((id): id is string => !!id))];
    if (!wanted.length) return new Map();
    const users = this.#db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, wanted)).all();
    return new Map(users.map((u) => [u.id, u]));
  }

  #policies(envId: string): PolicyLookup {
    const cache = new Map<string, ResolvedPolicy>();
    return (project) => {
      const key = project ?? "";
      let found = cache.get(key);
      if (!found) cache.set(key, (found = this.policyFor(envId, project)));
      return found;
    };
  }

  #toFinding(row: FindingRow, state: EnvironmentState | undefined, actors: Map<string, Actor>, policyOf: PolicyLookup): Finding {
    const rule = RULES_BY_ID.get(row.ruleId);
    const subject = state?.subjects.get(row.targetRef);
    const exception = documented(subject, row.ruleId);
    const exempt = exception?.exempt ?? false;
    const policy = row.status === "open" && !exempt ? policyOf(row.project).spec : null;
    const live = row.status === "open" || row.status === "accepted" ? subject?.violations.get(row.ruleId) : undefined;
    return {
      id: row.id,
      ruleId: row.ruleId,
      title: rule?.title ?? row.ruleId,
      severity: row.severity,
      category: rule?.category ?? "unknown",
      targetType: row.targetType,
      subject: row.targetRef,
      project: row.project,
      status: row.status,
      detail: row.detail,
      firstSeenAt: row.firstSeenAt.toISOString(),
      lastSeenAt: row.lastSeenAt.toISOString(),
      statusChangedAt: row.statusChangedAt.toISOString(),
      acceptedBy: row.acceptedBy ? (actors.get(row.acceptedBy) ?? { id: row.acceptedBy, name: "Deleted user" }) : null,
      reason: row.reason,
      acceptedUntil: iso(row.acceptedUntil),
      containers: (live?.containers ?? []).map((c) => ({ id: c.id, name: c.name, state: c.state })),
      imageId: row.imageId,
      imageRef: row.imageRef,
      acceptedSecrets: row.status === "accepted" ? row.acceptedSecrets : null,
      ...policyExceptionFields(exception),
      awaitingScan: Boolean(rule?.checkImage && !live && subject?.awaitingScan && (row.status === "open" || row.status === "accepted")),
      exempt,
      violatesPolicy: policy && blocks(policy, row.ruleId, row.severity) ? policy.name : null,
    };
  }

  #findings(envId: string, rows: FindingRow[]): Finding[] {
    const state = this.evaluator.state(envId);
    const actors = this.#actors(rows.map((r) => r.acceptedBy));
    const policyOf = this.#policies(envId);
    return sortFindings(rows.map((r) => this.#toFinding(r, state, actors, policyOf)));
  }

  summary(envId: string): PostureSummary {
    this.#environments.require(envId);
    const rows = this.#rows(envId);
    const state = this.evaluator.state(envId);
    const open = rows.filter((r) => r.status === "open");

    // Subjects: everything seen at the last evaluation, plus any with open findings (before the first one).
    const subjects = new Map<string, { targetType: "service" | "container"; project: string | null; rows: FindingRow[] }>();
    for (const s of state?.subjects.values() ?? []) subjects.set(s.subject.ref, { targetType: s.subject.type, project: s.subject.project, rows: [] });
    for (const r of open) {
      const entry = subjects.get(r.targetRef) ?? { targetType: r.targetType, project: r.project, rows: [] };
      entry.rows.push(r);
      subjects.set(r.targetRef, entry);
    }
    const env = environmentScore([...subjects.values()].map((s) => s.rows.map((r) => r.severity)));
    const subjectScores: SubjectScore[] = [...subjects.entries()]
      .map(([subject, s]) => {
        const score = scoreFindings(s.rows.map((r) => r.severity));
        return { subject, targetType: s.targetType, project: s.project, score: score.score, grade: score.grade, counts: score.counts };
      })
      .sort((a, b) => a.score - b.score || a.subject.localeCompare(b.subject));

    const statusCounts = { open: 0, accepted: 0, fixed: 0, removed: 0 };
    for (const g of groupFindings(rows.filter((r) => r.status !== "open" && r.status !== "accepted"))) statusCounts[g.members[0].status]++;
    for (const status of ["open", "accepted"] as const) statusCounts[status] = groupFindings(rows.filter((r) => r.status === status)).length;
    const envPolicy = this.policyFor(envId, null);
    const openFindings = this.#findings(envId, open);
    return {
      evaluatedAt: iso(state?.evaluatedAt ?? null),
      evaluating: this.evaluator.isEvaluating(envId),
      error: state?.error ?? null,
      score: env.score,
      grade: env.grade,
      uncappedGrade: env.uncappedGrade,
      cappedByCritical: env.cappedByCritical,
      // A problem in an image counts once here; every service using it still loses the points.
      counts: countGroups(open),
      scoreCounts: env.counts,
      statusCounts,
      subjects: subjectScores,
      top: groupFindings(openFindings)
        .slice(0, TOP_COUNT)
        .map(({ members }) => ({ ...members[0], users: members.length > 1 ? imageUsers(members) : null })),
      policy: { id: envPolicy.ref.id, name: envPolicy.ref.name, mode: envPolicy.ref.mode },
      policyViolations: groupFindings(openFindings.filter((f) => f.violatesPolicy !== null)).length,
    };
  }

  /** The subject of a container: from the last evaluation, else from a live inspect. */
  async #subjectOfContainer(env: { id: string; endpoint: string }, ref: string): Promise<string> {
    for (const s of this.evaluator.state(env.id)?.subjects.values() ?? []) {
      if (s.containers.some((c) => c.name === ref || c.id.startsWith(ref))) return s.subject.ref;
    }
    try {
      const inspect = (await withTimeout(this.#clients.get(env).getContainer(ref).inspect())) as unknown as ContainerInspect;
      return subjectOf(inspect).ref;
    } catch (error) {
      throw mapDockerError(error, "Container not found");
    }
  }

  async findings(envId: string, query: FindingsQuery): Promise<FindingsResponse> {
    const env = this.#environments.require(envId);
    let rows = this.#rows(envId);
    let scoped: FindingRow[] | null = null;
    if (query.container) {
      const subject = await this.#subjectOfContainer(env, query.container);
      rows = rows.filter((r) => r.targetRef === subject);
      scoped = rows;
    }
    if (query.stack) {
      rows = rows.filter((r) => r.project === query.stack);
      scoped = rows;
    }
    const score = scoped ? { ...scoreOf(scoped), counts: countGroups(scoped.filter((r) => r.status === "open")) } : null;
    if (query.rule) rows = rows.filter((r) => r.ruleId === query.rule);
    if (query.severity) rows = rows.filter((r) => query.severity?.includes(r.severity));
    if (query.status) rows = rows.filter((r) => query.status?.includes(r.status));
    return { findings: this.#findings(envId, rows), score };
  }

  #require(envId: string, id: string): FindingRow {
    this.#environments.require(envId);
    const row = this.#db
      .select()
      .from(schema.findings)
      .where(and(eq(schema.findings.id, id), eq(schema.findings.environmentId, envId)))
      .get();
    if (!row) throw errors.notFound("Finding not found");
    return row;
  }

  finding(envId: string, id: string): FindingDetail {
    const row = this.#require(envId, id);
    const events = this.#db
      .select()
      .from(schema.findingEvents)
      .where(eq(schema.findingEvents.findingId, id))
      .all()
      .sort((a, b) => b.at.getTime() - a.at.getTime());
    const actors = this.#actors([row.acceptedBy, ...events.map((e) => e.actorId)]);
    const live = (r: FindingRow) => r.status === "open" || r.status === "accepted";
    const group = row.imageId && live(row) ? this.#rows(envId).filter((r) => r.ruleId === row.ruleId && r.imageId === row.imageId && live(r)) : [];
    return {
      ...this.#toFinding(row, this.evaluator.state(envId), actors, this.#policies(envId)),
      history: events.map((e) => ({
        at: e.at.toISOString(),
        from: e.fromStatus,
        to: e.toStatus,
        actor: e.actorId ? (actors.get(e.actorId) ?? { id: e.actorId, name: "Deleted user" }) : null,
        reason: e.reason,
        acceptedUntil: iso(e.acceptedUntil),
      })),
      group: this.#findings(envId, group).sort((a, b) => a.subject.localeCompare(b.subject)),
    };
  }

  /** Accept an open finding (or extend an acceptance) for `days`, with a reason. */
  accept(envId: string, id: string, input: AcceptFindingInput, actor: PostureActor): { finding: FindingDetail; row: FindingRow; until: Date } {
    const row = this.#require(envId, id);
    if (row.status !== "open" && row.status !== "accepted") {
      throw errors.conflict(`Only open findings can be accepted (this one is ${row.status})`);
    }
    const now = this.#now();
    const until = new Date(now.getTime() + input.days * DAY_MS);
    this.#db.transaction((tx) => {
      tx.update(schema.findings)
        // A secret is accepted as found now: another one later opens the finding again.
        .set({ status: "accepted", statusChangedAt: now, acceptedBy: actor.id, reason: input.reason, acceptedUntil: until, acceptedSecrets: row.ruleId === SECRET_RULE_ID ? row.secrets : null })
        .where(eq(schema.findings.id, id))
        .run();
      tx.insert(schema.findingEvents)
        .values({ id: randomUUID(), findingId: id, at: now, fromStatus: row.status, toStatus: "accepted", actorId: actor.id, reason: input.reason, acceptedUntil: until })
        .run();
    });
    return { finding: this.finding(envId, id), row, until };
  }

  /**
   * Accept several open findings with one reason and expiry, each with its own
   * history and audit row. One that is already accepted keeps its acceptance.
   */
  acceptMany(envId: string, input: BulkAcceptFindingsInput, actor: BulkActor, bulk: string): BulkResult {
    this.#environments.require(envId);
    const rows = new Map(
      this.#db
        .select()
        .from(schema.findings)
        .where(and(eq(schema.findings.environmentId, envId), inArray(schema.findings.id, input.ids)))
        .all()
        .map((r) => [r.id, r]),
    );
    const { reason, days } = input;
    return bulkNow(input.ids, {
      db: this.#db,
      bulk,
      action: "posture.accept",
      targetType: "finding",
      envId,
      actor,
      now: this.#now,
      itemOf: (id) => {
        const row = rows.get(id);
        return { id, name: row ? `${row.ruleId} ${row.targetRef}` : id };
      },
      metadata: (id) => {
        const row = rows.get(id);
        return { days, reason, ...(row ? { ruleId: row.ruleId, subject: row.targetRef, severity: row.severity, from: row.status } : {}) };
      },
      each: (id) => {
        const row = rows.get(id);
        if (!row) return { skip: "No longer there", code: 404, metadata: {} };
        if (row.status !== "open") return { skip: `Already ${row.status}`, metadata: {} };
        const { until } = this.accept(envId, id, { reason, days }, actor);
        return { metadata: { acceptedUntil: until.toISOString() } };
      },
    });
  }

  /**
   * Accept a finding the pre-deploy gate found, before its container runs:
   * it becomes (or stays) an accepted finding on `project/service`, so it
   * counts for this deploy and, with the same expiry, once the container runs.
   * The evaluator keeps accepted findings of subjects it doesn't see.
   */
  acceptPlanned(
    envId: string,
    f: { ruleId: string; subject: string; project: string; severity: FindingSeverity; detail: string; secrets?: SecretRef[] | undefined },
    input: AcceptFindingInput,
    actor: PostureActor,
  ): { finding: FindingDetail; from: FindingStatus | null; until: Date } {
    this.#environments.require(envId);
    const now = this.#now();
    const until = new Date(now.getTime() + input.days * DAY_MS);
    const existing = this.#db
      .select()
      .from(schema.findings)
      .where(and(eq(schema.findings.environmentId, envId), eq(schema.findings.ruleId, f.ruleId), eq(schema.findings.targetRef, f.subject)))
      .get();
    const id = existing?.id ?? randomUUID();
    // What runs now stays covered if it was accepted; if it wasn't, the next evaluation says so.
    const covered = existing?.status === "accepted" ? (existing.acceptedSecrets ?? existing.secrets ?? []) : [];
    const secrets = f.secrets ? { secrets: secretRefs([...(existing?.secrets ?? []), ...f.secrets]), acceptedSecrets: secretRefs([...covered, ...f.secrets]) } : {};
    this.#db.transaction((tx) => {
      const accepted = { status: "accepted" as const, statusChangedAt: now, acceptedBy: actor.id, reason: input.reason, acceptedUntil: until, severity: f.severity, detail: f.detail, ...secrets };
      if (existing) tx.update(schema.findings).set(accepted).where(eq(schema.findings.id, id)).run();
      else {
        tx.insert(schema.findings)
          .values({ id, environmentId: envId, ruleId: f.ruleId, targetType: "service", targetRef: f.subject, project: f.project, firstSeenAt: now, lastSeenAt: now, ...accepted })
          .run();
      }
      tx.insert(schema.findingEvents)
        .values({ id: randomUUID(), findingId: id, at: now, fromStatus: existing?.status ?? null, toStatus: "accepted", actorId: actor.id, reason: input.reason, acceptedUntil: until })
        .run();
    });
    return { finding: this.finding(envId, id), from: existing?.status ?? null, until };
  }

  /** End an acceptance early: the finding is open again. */
  revoke(envId: string, id: string, reason: string | undefined, actor: PostureActor): { finding: FindingDetail; row: FindingRow } {
    const row = this.#require(envId, id);
    if (row.status !== "accepted") throw errors.conflict("Only accepted findings can be revoked");
    const now = this.#now();
    this.#db.transaction((tx) => {
      tx.update(schema.findings)
        .set({ status: "open", statusChangedAt: now, acceptedBy: null, reason: null, acceptedUntil: null, acceptedSecrets: null })
        .where(eq(schema.findings.id, id))
        .run();
      tx.insert(schema.findingEvents)
        .values({ id: randomUUID(), findingId: id, at: now, fromStatus: "accepted", toStatus: "open", actorId: actor.id, reason: reason || "Acceptance revoked", acceptedUntil: null })
        .run();
    });
    return { finding: this.finding(envId, id), row };
  }

  async evaluateNow(envId: string): Promise<PostureSummary> {
    this.#environments.require(envId);
    await this.evaluator.evaluate(envId);
    const error = this.evaluator.state(envId)?.error;
    if (error) throw errors.dockerUnavailable(`Couldn't evaluate: ${error}`);
    return this.summary(envId);
  }
}

export const findingIdSchema = z.string().uuid();
