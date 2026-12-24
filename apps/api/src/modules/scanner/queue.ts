/**
 * Scan queue: one entry per key (the image id), three priorities.
 * - 0: manual and pull-triggered scans, first.
 * - 1: Docker events and the daily sweep.
 * - 2: the startup scan of unscanned in-use images: last, and at most
 *      `lowConcurrency` at once so it never takes every slot.
 * Re-queuing a key that is waiting raises its priority; a key that is
 * running isn't queued twice. Tasks that share a `group` run one at a time
 * (an agent's environment: one image export over its tunnel at once), and one
 * that isn't `ready` (its agent isn't connected) waits without taking a slot.
 */
export const PRIORITY = { high: 0, normal: 1, low: 2 } as const;
export type Priority = (typeof PRIORITY)[keyof typeof PRIORITY];

export interface QueueTask {
  key: string;
  priority: Priority;
  /** "again" puts the task back where it was in the queue. */
  run: (signal: AbortSignal) => Promise<void | "again">;
  /** At most one task of a group runs at once; the others wait their turn, in order. */
  group?: string;
  /** Asked before starting it. When the answer changes, call `poke()`. */
  ready?: () => boolean;
  /** Whose work it is, for `dropOwner` (an environment's id). */
  owner?: string;
}

interface Waiting extends QueueTask {
  seq: number;
}

export class ScanQueue {
  readonly #concurrency: number;
  readonly #lowConcurrency: number;
  readonly #waiting = new Map<string, Waiting>();
  readonly #running = new Map<string, { priority: Priority; group: string | null; controller: AbortController; done: Promise<void> }>();
  #seq = 0;
  #stopped = false;

  constructor(opts: { concurrency: number; lowConcurrency?: number }) {
    this.#concurrency = Math.max(1, opts.concurrency);
    this.#lowConcurrency = Math.max(1, Math.min(opts.lowConcurrency ?? 1, this.#concurrency));
  }

  /** "queued" (new), "raised" (was waiting at a lower priority), "waiting" or "running" (already there). */
  add(task: QueueTask): "queued" | "raised" | "waiting" | "running" {
    if (this.#stopped) return "waiting";
    if (this.#running.has(task.key)) return "running";
    const existing = this.#waiting.get(task.key);
    if (existing) {
      if (task.priority < existing.priority) {
        existing.priority = task.priority;
        existing.run = task.run;
        if (task.group !== undefined) existing.group = task.group;
        this.#pump();
        return "raised";
      }
      return "waiting";
    }
    this.#waiting.set(task.key, { ...task, seq: this.#seq++ });
    this.#pump();
    return "queued";
  }

  has(key: string): boolean {
    return this.#waiting.has(key) || this.#running.has(key);
  }

  isRunning(key: string): boolean {
    return this.#running.has(key);
  }

  get size(): { waiting: number; running: number } {
    return { waiting: this.#waiting.size, running: this.#running.size };
  }

  /** Waiting keys in the order they'll run. */
  waitingKeys(): string[] {
    return this.#ordered().map((w) => w.key);
  }

  runningKeys(): string[] {
    return [...this.#running.keys()];
  }

  /** Drop a waiting task (not a running one). */
  remove(key: string): boolean {
    return this.#waiting.delete(key);
  }

  /** Drop every waiting task of an owner (not a running one). Returns their keys, in order. */
  dropOwner(owner: string): string[] {
    const keys = this.#ordered().filter((w) => w.owner === owner).map((w) => w.key);
    for (const key of keys) this.#waiting.delete(key);
    return keys;
  }

  /** Something a task waits for may have changed: start what can start. */
  poke(): void {
    this.#pump();
  }

  #ordered(): Waiting[] {
    return [...this.#waiting.values()].sort((a, b) => a.priority - b.priority || a.seq - b.seq);
  }

  #pump(): void {
    if (this.#stopped) return;
    while (this.#running.size < this.#concurrency) {
      const running = [...this.#running.values()];
      const lowRunning = running.filter((r) => r.priority === PRIORITY.low).length;
      const busyGroups = new Set(running.map((r) => r.group).filter((g): g is string => g !== null));
      const next = this.#ordered().find(
        (w) => (w.priority !== PRIORITY.low || lowRunning < this.#lowConcurrency) && (w.group === undefined || !busyGroups.has(w.group)) && (w.ready?.() ?? true),
      );
      if (!next) return;
      this.#waiting.delete(next.key);
      const controller = new AbortController();
      const done = Promise.resolve()
        .then(() => next.run(controller.signal))
        .catch(() => {
          // run() records its own failures.
        })
        .then((outcome) => {
          this.#running.delete(next.key);
          if (outcome === "again" && !this.#stopped) this.#waiting.set(next.key, next);
          this.#pump();
        });
      this.#running.set(next.key, { priority: next.priority, group: next.group ?? null, controller, done });
    }
  }

  /** Stop taking work, abort what runs, and wait for it to settle. */
  async stop(timeoutMs = 10_000): Promise<string[]> {
    this.#stopped = true;
    const dropped = [...this.#waiting.keys()];
    this.#waiting.clear();
    const running = [...this.#running.values()];
    for (const r of running) r.controller.abort();
    await Promise.race([Promise.allSettled(running.map((r) => r.done)), new Promise((r) => setTimeout(r, timeoutMs).unref())]);
    return dropped;
  }
}
