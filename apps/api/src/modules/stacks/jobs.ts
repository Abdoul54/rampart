import { randomUUID } from "node:crypto";
import type { StackJob, StackJobKind, StackJobStatus } from "@bulkhead/shared";
import { errors } from "../../lib/errors.ts";

/** Output lines kept per job (oldest dropped first). Memory only: lost on restart. */
export const JOB_OUTPUT_LINES = 2000;

export type JobEvent = { type: "line"; line: string } | { type: "finished"; job: StackJob };

export interface JobOutcome {
  status: Exclude<StackJobStatus, "running">;
  exitCode: number | null;
  error?: string | undefined;
}

export interface JobContext {
  line: (line: string) => void;
  signal: AbortSignal;
}

interface JobState {
  job: StackJob;
  stackId: string;
  lines: string[];
  /** Lines dropped from the front of `lines`. */
  dropped: number;
  listeners: Set<(event: JobEvent) => void>;
  controller: AbortController;
}

/**
 * Long-running compose operations. At most one job per stack runs at a time;
 * requests return as soon as it's started and clients follow its output over
 * a WebSocket. Only the latest job per stack is kept.
 */
export class StackJobs {
  readonly #latest = new Map<string, JobState>();
  readonly #now: () => Date;

  constructor(deps: { now?: () => Date } = {}) {
    this.#now = deps.now ?? (() => new Date());
  }

  isRunning(stackId: string): boolean {
    return this.#latest.get(stackId)?.job.status === "running";
  }

  latest(stackId: string): StackJob | null {
    return this.#latest.get(stackId)?.job ?? null;
  }

  /**
   * Start a job. `work` does the compose calls; `onFinished` runs once it
   * settles (audit row, deployedAt). Throws 409 if one is already running.
   */
  start(
    stackId: string,
    kind: StackJobKind,
    startedBy: string | null,
    work: (ctx: JobContext) => Promise<JobOutcome>,
    onFinished: (job: StackJob) => void,
  ): StackJob {
    if (this.isRunning(stackId)) throw errors.conflict("Another operation is already running on this stack");
    const state: JobState = {
      job: {
        id: randomUUID(),
        kind,
        status: "running",
        startedAt: this.#now().toISOString(),
        finishedAt: null,
        exitCode: null,
        startedBy,
        error: null,
      },
      stackId,
      lines: [],
      dropped: 0,
      listeners: new Set(),
      controller: new AbortController(),
    };
    this.#latest.set(stackId, state);

    const line = (text: string) => {
      state.lines.push(text);
      if (state.lines.length > JOB_OUTPUT_LINES) {
        state.lines.shift();
        state.dropped++;
      }
      for (const listener of state.listeners) listener({ type: "line", line: text });
    };

    // Start on the next macrotask: the request's own audit row ("stacks.deploy",
    // written once the handler returns) must come before "stacks.job_finished".
    void new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => work({ line, signal: state.controller.signal }))
      .catch((error: unknown): JobOutcome => ({
        status: "failed",
        exitCode: null,
        error: error instanceof Error ? error.message.slice(0, 300) : "Unexpected error",
      }))
      .then((outcome) => {
        state.job = {
          ...state.job,
          status: state.controller.signal.aborted ? "interrupted" : outcome.status,
          exitCode: outcome.exitCode,
          error: outcome.error ?? null,
          finishedAt: this.#now().toISOString(),
        };
        try {
          onFinished(state.job);
        } finally {
          for (const listener of state.listeners) listener({ type: "finished", job: state.job });
          state.listeners.clear();
        }
      });

    return state.job;
  }

  /**
   * Follow a stack's latest job: returns what's buffered so far, then calls
   * `listener` for new lines and once when it finishes. null if there's no job.
   */
  subscribe(
    stackId: string,
    listener: (event: JobEvent) => void,
  ): { job: StackJob; backlog: string[]; dropped: number; unsubscribe: () => void } | null {
    const state = this.#latest.get(stackId);
    if (!state) return null;
    if (state.job.status === "running") state.listeners.add(listener);
    return {
      job: state.job,
      backlog: [...state.lines],
      dropped: state.dropped,
      unsubscribe: () => state.listeners.delete(listener),
    };
  }

  /** Shutdown: stop every running compose process. */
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

  forget(stackId: string): void {
    if (!this.isRunning(stackId)) this.#latest.delete(stackId);
  }
}
