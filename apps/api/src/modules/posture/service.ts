import { randomUUID } from "node:crypto";
import { and, type Db, eq, type FindingRow, inArray, schema } from "@rampart/db";
import {
  COMPONENT_LABEL,
  type ContainerInspect,
  documentedException,
  environmentScore,
  exceptionFields as policyExceptionFields,
  RULES_BY_ID,
  SELF_LABEL,
  SEVERITIES,
  scoreFindings,
  subjectOf,
} from "@rampart/policy";
import type {
  AcceptFindingInput,
  Actor,
  Finding,
  FindingDetail,
  FindingSeverity,
  FindingStatus,
  FindingsResponse,
  PostureSummary,
  ScoreSummary,
  SubjectScore,
} from "@rampart/shared";
import { z } from "zod";
import { mapDockerError } from "../../lib/docker-call.ts";
import { errors } from "../../lib/errors.ts";
import type { DockerClients } from "../environments/docker.ts";
import { withTimeout } from "../environments/docker.ts";
import type { EnvironmentService } from "../environments/service.ts";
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

/** Documented exceptions on Rampart's own containers (the subject's live state says which part, and whether it mounts the socket). */
function exceptionFields(subject: SubjectState | undefined, ruleId: string) {
  if (!subject?.isSelf) return policyExceptionFields(null);
  const labels = { [SELF_LABEL]: "true", ...(subject.component ? { [COMPONENT_LABEL]: subject.component } : {}) };
  return policyExceptionFields(documentedException(ruleId, labels, { directSocket: subject.violations.has("RP-C002") }));
}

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

  #toFinding(row: FindingRow, state: EnvironmentState | undefined, actors: Map<string, Actor>): Finding {
    const rule = RULES_BY_ID.get(row.ruleId);
    const subject = state?.subjects.get(row.targetRef);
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
      ...exceptionFields(subject, row.ruleId),
      awaitingScan: Boolean(rule?.checkImage && !live && subject?.awaitingScan && (row.status === "open" || row.status === "accepted")),
    };
  }

  #findings(envId: string, rows: FindingRow[]): Finding[] {
    const state = this.evaluator.state(envId);
    const actors = this.#actors(rows.map((r) => r.acceptedBy));
    return sortFindings(rows.map((r) => this.#toFinding(r, state, actors)));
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
    for (const r of rows) statusCounts[r.status]++;
    return {
      evaluatedAt: iso(state?.evaluatedAt ?? null),
      evaluating: this.evaluator.isEvaluating(envId),
      error: state?.error ?? null,
      score: env.score,
      grade: env.grade,
      uncappedGrade: env.uncappedGrade,
      cappedByCritical: env.cappedByCritical,
      counts: env.counts,
      statusCounts,
      subjects: subjectScores,
      top: this.#findings(envId, open).slice(0, TOP_COUNT),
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
    const score = scoped ? scoreOf(scoped) : null;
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
    return {
      ...this.#toFinding(row, this.evaluator.state(envId), actors),
      history: events.map((e) => ({
        at: e.at.toISOString(),
        from: e.fromStatus,
        to: e.toStatus,
        actor: e.actorId ? (actors.get(e.actorId) ?? { id: e.actorId, name: "Deleted user" }) : null,
        reason: e.reason,
        acceptedUntil: iso(e.acceptedUntil),
      })),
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
        .set({ status: "accepted", statusChangedAt: now, acceptedBy: actor.id, reason: input.reason, acceptedUntil: until })
        .where(eq(schema.findings.id, id))
        .run();
      tx.insert(schema.findingEvents)
        .values({ id: randomUUID(), findingId: id, at: now, fromStatus: row.status, toStatus: "accepted", actorId: actor.id, reason: input.reason, acceptedUntil: until })
        .run();
    });
    return { finding: this.finding(envId, id), row, until };
  }

  /** End an acceptance early: the finding is open again. */
  revoke(envId: string, id: string, reason: string | undefined, actor: PostureActor): { finding: FindingDetail; row: FindingRow } {
    const row = this.#require(envId, id);
    if (row.status !== "accepted") throw errors.conflict("Only accepted findings can be revoked");
    const now = this.#now();
    this.#db.transaction((tx) => {
      tx.update(schema.findings)
        .set({ status: "open", statusChangedAt: now, acceptedBy: null, reason: null, acceptedUntil: null })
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
