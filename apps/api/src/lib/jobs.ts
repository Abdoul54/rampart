import { randomUUID } from "node:crypto";
import type { JobInfo, JobStatus } from "@rampart/shared";
import { errors } from "./errors.ts";

/** Output lines kept per job in memory (oldest dropped first). Callers that pass `checkpoint` also save them as the job runs. */
export const JOB_OUTPUT_LINES = 2000;
/** Finished jobs kept for following/listing, across all keys (oldest forgotten first). */
export const JOBS_RETAINED = 200;

export type JobEvent<J extends JobInfo = JobInfo> = { type: "line"; line: string } | { type: "finished"; job: J };

export interface JobOutcome {
  status: Exclude<JobStatus, "running">;
  exitCode: number | null;
  error?: string | undefined;
}

/** What a job printed: the last JOB_OUTPUT_LINES lines, and how many came before them. */
export interface JobOutput {
  lines: readonly string[];
  dropped: number;
}

export interface JobContext {
  line: (line: string) => void;
  signal: AbortSignal;
}

export interface JobSubscription<J extends JobInfo> {
  job: J;
  backlog: string[];
  dropped: number;
  unsubscribe: () => void;
}

interface JobState<K extends string> {
  job: JobInfo<K>;
  key: string;
  /** Environment the job belongs to (for permission checks when following it). */
  scope: string;
  /** What it acts on, e.g. a stack name or an image reference. */
  label: string;
  lines: string[];
  dropped: number;
  /** Lines printed so far (kept or dropped): tells a checkpoint whether there's anything new. */
  printed: number;
  listeners: Set<(event: JobEvent<JobInfo<K>>) => void>;
  controller: AbortController;
}

export interface StartJob<K extends string> {
  key: string;
  kind: K;
  scope: string;
  label: string;
  startedBy: string | null;
  /** Message for the 409 when a job with this key is already running. */
  busyMessage?: string;
  work: (ctx: JobContext) => Promise<JobOutcome>;
  /** Runs once when it settles (audit row, bookkeeping), with the output it kept. */
  onFinished: (job: JobInfo<K>, output: JobOutput) => void;
  /**
   * Save the output while the job runs: once when it starts, then every
   * `everyMs` when there are new lines, so a crash keeps it up to then.
   * `onFinished` saves the end. A failing write is logged, never fatal.
   */
  checkpoint?: { everyMs: number; write: (job: JobInfo<K>, output: JobOutput) => void };
}

/**
 * Long-running operations. At most one job per key runs at a time; requests
 * return as soon as it's started and clients follow its output over a
 * WebSocket. Only the latest job per key is kept.
 */
export class JobRunner<K extends string = string> {
  readonly #latest = new Map<string, JobState<K>>();
  readonly #byId = new Map<string, JobState<K>>();
  readonly #now: () => Date;
  readonly #retained: number;

  /** A job in this scope started or finished. Set at wiring time: tells open pages (the Activity island). */
  onChange: (scope: string) => void = () => {};

  constructor(deps: { now?: () => Date; retained?: number } = {}) {
    this.#now = deps.now ?? (() => new Date());
    this.#retained = deps.retained ?? JOBS_RETAINED;
  }

  isRunning(key: string): boolean {
    return this.#latest.get(key)?.job.status === "running";
  }

  latest(key: string): JobInfo<K> | null {
    return this.#latest.get(key)?.job ?? null;
  }

  /** A job by id, with where it belongs. */
  get(jobId: string): { job: JobInfo<K>; key: string; scope: string; label: string } | null {
    const state = this.#byId.get(jobId);
    return state ? { job: state.job, key: state.key, scope: state.scope, label: state.label } : null;
  }

  /** Latest job per key in a scope, newest first. */
  list(scope: string, filter: (key: string) => boolean = () => true): { job: JobInfo<K>; label: string }[] {
    return [...this.#latest.values()]
      .filter((s) => s.scope === scope && filter(s.key))
      .sort((a, b) => b.job.startedAt.localeCompare(a.job.startedAt))
      .map((s) => ({ job: s.job, label: s.label }));
  }

  /** Start a job. Throws 409 if one with the same key is already running. */
  start(opts: StartJob<K>): JobInfo<K> {
    if (this.isRunning(opts.key)) throw errors.conflict(opts.busyMessage ?? "Another operation is already running");
    const previous = this.#latest.get(opts.key);
    if (previous) this.#byId.delete(previous.job.id);
    const state: JobState<K> = {
      job: {
        id: randomUUID(),
        kind: opts.kind,
        status: "running",
        startedAt: this.#now().toISOString(),
        finishedAt: null,
        exitCode: null,
        startedBy: opts.startedBy,
        error: null,
      },
      key: opts.key,
      scope: opts.scope,
      label: opts.label,
      lines: [],
      dropped: 0,
      printed: 0,
      listeners: new Set(),
      controller: new AbortController(),
    };
    // Re-insert so iteration order is oldest first (for trimming).
    this.#latest.delete(opts.key);
    this.#latest.set(opts.key, state);
    this.#byId.set(state.job.id, state);
    this.#trim();

    const line = (text: string) => {
      state.printed++;
      state.lines.push(text);
      if (state.lines.length > JOB_OUTPUT_LINES) {
        state.lines.shift();
        state.dropped++;
      }
      for (const listener of state.listeners) listener({ type: "line", line: text });
    };

    let saved = -1;
    const save = () => {
      if (!opts.checkpoint || saved === state.printed) return;
      saved = state.printed;
      try {
        opts.checkpoint.write(state.job, { lines: state.lines, dropped: state.dropped });
      } catch (error) {
        console.error(`jobs: couldn't save the output of job ${state.job.id} so far: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    save();
    const timer = opts.checkpoint ? setInterval(save, opts.checkpoint.everyMs) : undefined;
    timer?.unref();
    this.#changed(opts.scope);

    // Start on the next macrotask: the request's own audit row (written once
    // the handler returns) must come before the job's "finished" row.
    void new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => opts.work({ line, signal: state.controller.signal }))
      .catch((error: unknown): JobOutcome => ({
        status: "failed",
        exitCode: null,
        error: error instanceof Error ? error.message.slice(0, 300) : "Unexpected error",
      }))
      .then((outcome) => {
        clearInterval(timer);
        state.job = {
          ...state.job,
          status: state.controller.signal.aborted ? "interrupted" : outcome.status,
          exitCode: outcome.exitCode,
          error: outcome.error ?? null,
          finishedAt: this.#now().toISOString(),
        };
        try {
          opts.onFinished(state.job, { lines: state.lines, dropped: state.dropped });
        } finally {
          for (const listener of state.listeners) listener({ type: "finished", job: state.job });
          state.listeners.clear();
          this.#changed(opts.scope);
        }
      });

    return state.job;
  }

  #changed(scope: string): void {
    try {
      this.onChange(scope);
    } catch {
      // Telling pages is best effort: never a job's problem.
    }
  }

  #subscribe(state: JobState<K> | undefined, listener: (event: JobEvent<JobInfo<K>>) => void): JobSubscription<JobInfo<K>> | null {
    if (!state) return null;
    if (state.job.status === "running") state.listeners.add(listener);
    return {
      job: state.job,
      backlog: [...state.lines],
      dropped: state.dropped,
      unsubscribe: () => state.listeners.delete(listener),
    };
  }

  /** Follow the latest job for a key: what's buffered so far, then new lines and the finish. */
  subscribe(key: string, listener: (event: JobEvent<JobInfo<K>>) => void) {
    return this.#subscribe(this.#latest.get(key), listener);
  }

  /** Same, by job id. */
  subscribeJob(jobId: string, listener: (event: JobEvent<JobInfo<K>>) => void) {
    return this.#subscribe(this.#byId.get(jobId), listener);
  }

  /** Shutdown: stop every running job. */
  abortAll(): void {
    for (const state of this.#latest.values()) if (state.job.status === "running") state.controller.abort();
  }

  /** Wait for running jobs to settle (after abortAll), up to `ms`. */
  async settle(ms: number): Promise<void> {
    const end = Date.now() + ms;
    while ([...this.#latest.values()].some((s) => s.job.status === "running") && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  forget(key: string): void {
    const state = this.#latest.get(key);
    if (!state || state.job.status === "running") return;
    this.#latest.delete(key);
    this.#byId.delete(state.job.id);
  }

  #trim(): void {
    if (this.#latest.size <= this.#retained) return;
    for (const [key, state] of this.#latest) {
      if (this.#latest.size <= this.#retained) break;
      if (state.job.status !== "running") {
        this.#latest.delete(key);
        this.#byId.delete(state.job.id);
      }
    }
  }
}
