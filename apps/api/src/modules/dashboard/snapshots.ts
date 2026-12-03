import { randomUUID } from "node:crypto";
import { and, asc, desc, type Db, eq, gte, lt, lte, type PostureSnapshotRow, schema } from "@bulkhead/db";
import { addDays, type Grade, type PostureSnapshot, type PostureTrend, SNAPSHOT_RETENTION_DAYS, utcDay } from "@bulkhead/shared";
import type { PostureEvaluator } from "../posture/evaluator.ts";
import type { PostureService } from "../posture/service.ts";

export const toSnapshot = (row: PostureSnapshotRow): PostureSnapshot => ({
  day: row.day,
  score: row.score,
  grade: row.grade as Grade,
  findings: { critical: row.criticalFindings, high: row.highFindings, medium: row.mediumFindings, low: row.lowFindings },
  criticalCves: row.criticalCves,
  containers: { running: row.containersRunning, total: row.containersTotal },
});

/**
 * The daily posture snapshot: written after the first evaluation of each UTC
 * day (insert-or-ignore, so concurrent or repeated evaluations are harmless),
 * never updated. Rows past the retention are deleted on the next write.
 */
export class SnapshotService {
  readonly #db: Db;
  readonly #posture: PostureService;
  readonly #evaluator: PostureEvaluator;
  readonly #criticalCves: (envId: string) => Promise<number | null>;
  readonly #now: () => Date;

  constructor(deps: {
    db: Db;
    posture: PostureService;
    evaluator: PostureEvaluator;
    /** Distinct non-accepted critical CVE ids in in-use images (the scanner). */
    criticalCves: (envId: string) => Promise<number | null>;
    now?: () => Date;
  }) {
    this.#db = deps.db;
    this.#posture = deps.posture;
    this.#evaluator = deps.evaluator;
    this.#criticalCves = deps.criticalCves;
    this.#now = deps.now ?? (() => new Date());
  }

  #get(envId: string, day: string): PostureSnapshotRow | undefined {
    return this.#db
      .select()
      .from(schema.postureSnapshots)
      .where(and(eq(schema.postureSnapshots.environmentId, envId), eq(schema.postureSnapshots.day, day)))
      .get();
  }

  /** Today's snapshot if there isn't one yet. Returns whether a row was written. */
  async record(envId: string): Promise<boolean> {
    const day = utcDay(this.#now());
    if (this.#get(envId, day)) return false;
    const containers = this.#evaluator.state(envId)?.containers;
    if (!containers) return false;
    const summary = this.#posture.summary(envId);
    const criticalCves = await this.#criticalCves(envId).catch(() => null);
    const written = this.#db
      .insert(schema.postureSnapshots)
      .values({
        id: randomUUID(),
        environmentId: envId,
        day,
        score: summary.score,
        grade: summary.grade,
        criticalFindings: summary.counts.critical,
        highFindings: summary.counts.high,
        mediumFindings: summary.counts.medium,
        lowFindings: summary.counts.low,
        criticalCves,
        containersRunning: containers.running,
        containersTotal: containers.total,
        createdAt: this.#now(),
      })
      .onConflictDoNothing()
      .run();
    if (written.changes > 0) this.prune();
    return written.changes > 0;
  }

  /** Delete snapshots older than the retention (all environments). */
  prune(): number {
    const cutoff = addDays(utcDay(this.#now()), -SNAPSHOT_RETENTION_DAYS);
    return this.#db.delete(schema.postureSnapshots).where(lt(schema.postureSnapshots.day, cutoff)).run().changes;
  }

  /** The last `days` UTC days, today included. */
  trend(envId: string, days: number): PostureTrend {
    const to = utcDay(this.#now());
    const from = addDays(to, -(days - 1));
    const rows = this.#db
      .select()
      .from(schema.postureSnapshots)
      .where(and(eq(schema.postureSnapshots.environmentId, envId), gte(schema.postureSnapshots.day, from), lte(schema.postureSnapshots.day, to)))
      .orderBy(asc(schema.postureSnapshots.day))
      .all();
    return { days, from, to, points: rows.map(toSnapshot) };
  }

  /** Snapshots from `from` (inclusive) to today. */
  since(envId: string, from: string): PostureSnapshot[] {
    return this.#db
      .select()
      .from(schema.postureSnapshots)
      .where(and(eq(schema.postureSnapshots.environmentId, envId), gte(schema.postureSnapshots.day, from)))
      .orderBy(asc(schema.postureSnapshots.day))
      .all()
      .map(toSnapshot);
  }

  latest(envId: string): PostureSnapshot | null {
    const row = this.#db
      .select()
      .from(schema.postureSnapshots)
      .where(eq(schema.postureSnapshots.environmentId, envId))
      .orderBy(desc(schema.postureSnapshots.day))
      .limit(1)
      .get();
    return row ? toSnapshot(row) : null;
  }

  on(envId: string, day: string): PostureSnapshot | null {
    const row = this.#get(envId, day);
    return row ? toSnapshot(row) : null;
  }
}
