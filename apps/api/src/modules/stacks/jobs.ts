import type { StackJob, StackJobKind } from "@rampart/shared";
import { type JobContext, type JobEvent as GenericJobEvent, type JobOutcome, type JobOutput, JobRunner } from "../../lib/jobs.ts";

export { JOB_OUTPUT_LINES, type JobContext, type JobOutcome, type JobOutput } from "../../lib/jobs.ts";
export type JobEvent = GenericJobEvent<StackJob>;

/**
 * Compose operations, one at a time per stack (keyed by stack id). Only the
 * latest job per stack is kept. A thin wrapper over the generic JobRunner.
 */
export class StackJobs {
  readonly #runner: JobRunner<StackJobKind>;

  constructor(deps: { now?: () => Date } = {}) {
    this.#runner = new JobRunner<StackJobKind>(deps);
  }

  /** A job in this environment started or finished (see JobRunner.onChange). */
  set onChange(fn: (envId: string) => void) {
    this.#runner.onChange = fn;
  }

  isRunning(stackId: string): boolean {
    return this.#runner.isRunning(stackId);
  }

  latest(stackId: string): StackJob | null {
    return this.#runner.latest(stackId);
  }

  start(
    envId: string,
    stackId: string,
    kind: StackJobKind,
    startedBy: string | null,
    work: (ctx: JobContext) => Promise<JobOutcome>,
    onFinished: (job: StackJob, output: JobOutput) => void,
    checkpoint?: { everyMs: number; write: (job: StackJob, output: JobOutput) => void },
  ): StackJob {
    return this.#runner.start({
      key: stackId,
      kind,
      scope: envId,
      label: stackId,
      startedBy,
      busyMessage: "Another operation is already running on this stack",
      work,
      onFinished,
      ...(checkpoint ? { checkpoint } : {}),
    });
  }

  subscribe(stackId: string, listener: (event: JobEvent) => void) {
    return this.#runner.subscribe(stackId, listener);
  }

  abortAll(): void {
    this.#runner.abortAll();
  }

  settle(ms: number): Promise<void> {
    return this.#runner.settle(ms);
  }

  forget(stackId: string): void {
    this.#runner.forget(stackId);
  }
}
