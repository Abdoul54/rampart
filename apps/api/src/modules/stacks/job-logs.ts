import { and, type Db, desc, eq, inArray, schema, type StackJobLogRow } from "@rampart/db";
import type { StackJob, StackJobKind, StackJobLog, StackJobRecord } from "@rampart/shared";
import type { JobOutput } from "./jobs.ts";

/** Finished jobs kept per stack (oldest removed first). */
export const JOB_LOGS_PER_STACK = 10;
/** Stored output per job, in UTF-8 bytes. Over it, the start is dropped: the end is where errors are. */
export const JOB_LOG_MAX_BYTES = 256 * 1024;
/** How often a running job's output is saved (when it printed something new). */
export const JOB_LOG_CHECKPOINT_MS = 3000;
/** Shown on a job whose process died with Rampart (crash, kill, a restart that couldn't wait for it). */
export const INTERRUPTED_BY_RESTART = "Rampart stopped while this ran. The output ends at its last save, up to a few seconds before.";

/**
 * compose's plain progress prints a line per tick for every layer
 * ("a1b2c3d4e5f6 Downloading 3.146MB"). Stored logs keep only the latest
 * tick of a run of the same layer and step, so the size cap spends itself
 * on lines a person reads.
 */
const PROGRESS = /^\s*([0-9a-f]{12}) (Downloading|Extracting|Waiting|Verifying Checksum)\b/;

export function compactProgress(lines: readonly string[]): { lines: string[]; removed: number } {
  const out: string[] = [];
  let lastKey: string | null = null;
  let removed = 0;
  for (const line of lines) {
    const m = PROGRESS.exec(line);
    const key = m ? `${m[1]} ${m[2]}` : null;
    if (key !== null && key === lastKey) {
      out[out.length - 1] = line;
      removed++;
      continue;
    }
    out.push(line);
    lastKey = key;
  }
  return { lines: out, removed };
}

/** The end of the output that fits in `maxBytes` (newline-joined), and how many lines it left out. */
export function tailWithin(lines: readonly string[], maxBytes: number): { lines: string[]; cut: number } {
  let bytes = 0;
  let start = lines.length;
  while (start > 0) {
    const size = Buffer.byteLength(lines[start - 1] ?? "") + 1;
    if (bytes + size > maxBytes) break;
    bytes += size;
    start--;
  }
  return { lines: lines.slice(start), cut: start };
}

function toRecord(row: Omit<StackJobLogRow, "output">): StackJobRecord {
  return {
    id: row.id,
    kind: row.kind as StackJobKind,
    status: row.status as StackJobRecord["status"],
    startedAt: row.startedAt.toISOString(),
    // While it runs, the column holds the last save, not an end.
    finishedAt: row.status === "running" ? null : row.finishedAt.toISOString(),
    exitCode: row.exitCode,
    startedBy: row.startedBy,
    error: row.error,
    lineCount: row.lineCount,
    droppedLines: row.droppedLines,
  };
}

const RECORD_COLUMNS = {
  id: schema.stackJobLogs.id,
  stackId: schema.stackJobLogs.stackId,
  environmentId: schema.stackJobLogs.environmentId,
  kind: schema.stackJobLogs.kind,
  status: schema.stackJobLogs.status,
  exitCode: schema.stackJobLogs.exitCode,
  error: schema.stackJobLogs.error,
  startedBy: schema.stackJobLogs.startedBy,
  startedAt: schema.stackJobLogs.startedAt,
  finishedAt: schema.stackJobLogs.finishedAt,
  lineCount: schema.stackJobLogs.lineCount,
  droppedLines: schema.stackJobLogs.droppedLines,
};

/**
 * Logs of compose jobs: saved while they run (checkpoints) and when they
 * end. The lines arrive already scrubbed of the stack's secrets (the job
 * scrubs each line before anyone sees it).
 */
export class StackJobLogs {
  readonly #db: Db;
  readonly #perStack: number;
  readonly #maxBytes: number;

  constructor(db: Db, opts: { perStack?: number; maxBytes?: number } = {}) {
    this.#db = db;
    this.#perStack = opts.perStack ?? JOB_LOGS_PER_STACK;
    this.#maxBytes = opts.maxBytes ?? JOB_LOG_MAX_BYTES;
  }

  /** Store a finished job's output (over what was saved while it ran), then forget the stack's oldest beyond the limit. */
  save(stack: { id: string; environmentId: string }, job: StackJob, output: JobOutput): void {
    this.#write(stack, job, output, new Date(job.finishedAt ?? job.startedAt));
  }

  /** Save a running job's output so far: a crash keeps it up to `at`. */
  checkpoint(stack: { id: string; environmentId: string }, job: StackJob, output: JobOutput, at: Date): void {
    this.#write(stack, job, output, at);
  }

  /**
   * At startup: jobs still marked running belonged to a process that is
   * gone. Mark them interrupted; they keep the output saved up to then, and
   * end at their last save.
   */
  recoverInterrupted(): number {
    return this.#db
      .update(schema.stackJobLogs)
      .set({ status: "interrupted", error: INTERRUPTED_BY_RESTART })
      .where(eq(schema.stackJobLogs.status, "running"))
      .run().changes;
  }

  #write(stack: { id: string; environmentId: string }, job: StackJob, output: JobOutput, at: Date): void {
    const compact = compactProgress(output.lines);
    const kept = tailWithin(compact.lines, this.#maxBytes);
    const values = {
      status: job.status,
      exitCode: job.exitCode,
      error: job.error,
      finishedAt: at,
      output: kept.lines.join("\n"),
      lineCount: kept.lines.length,
      // Progress ticks folded into their latest aren't "dropped": nothing was lost.
      droppedLines: output.dropped + kept.cut,
    };
    this.#db.transaction((tx) => {
      tx.insert(schema.stackJobLogs)
        .values({
          id: job.id,
          stackId: stack.id,
          environmentId: stack.environmentId,
          kind: job.kind,
          startedBy: job.startedBy,
          startedAt: new Date(job.startedAt),
          ...values,
        })
        .onConflictDoUpdate({ target: schema.stackJobLogs.id, set: values })
        .run();
      const old = tx
        .select({ id: schema.stackJobLogs.id })
        .from(schema.stackJobLogs)
        .where(eq(schema.stackJobLogs.stackId, stack.id))
        .orderBy(desc(schema.stackJobLogs.startedAt), desc(schema.stackJobLogs.id))
        .offset(this.#perStack)
        .limit(1000)
        .all();
      if (old.length) tx.delete(schema.stackJobLogs).where(inArray(schema.stackJobLogs.id, old.map((r) => r.id))).run();
    });
  }

  /** The stack's kept jobs, newest first (without their output). */
  list(stackId: string, kinds?: readonly StackJobKind[]): StackJobRecord[] {
    const where = kinds
      ? and(eq(schema.stackJobLogs.stackId, stackId), inArray(schema.stackJobLogs.kind, [...kinds]))
      : eq(schema.stackJobLogs.stackId, stackId);
    return this.#db
      .select(RECORD_COLUMNS)
      .from(schema.stackJobLogs)
      .where(where)
      .orderBy(desc(schema.stackJobLogs.startedAt), desc(schema.stackJobLogs.id))
      .all()
      .map(toRecord);
  }

  /** The latest finished one (a running job is followed live, not read from here). */
  latest(stackId: string, kinds?: readonly StackJobKind[]): StackJobRecord | null {
    return this.list(stackId, kinds).find((j) => j.status !== "running") ?? null;
  }

  /** One job's log, only if it belongs to this stack. */
  get(stackId: string, jobId: string): StackJobLog | null {
    const row = this.#db
      .select()
      .from(schema.stackJobLogs)
      .where(and(eq(schema.stackJobLogs.stackId, stackId), eq(schema.stackJobLogs.id, jobId)))
      .get();
    if (!row) return null;
    return { job: toRecord(row), lines: row.output === "" && row.lineCount === 0 ? [] : row.output.split("\n") };
  }
}
