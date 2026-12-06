import type { DockerClient, DockerFilters } from "../environments/docker.ts";
import { withTimeout } from "../environments/docker.ts";

/**
 * Runs `fn` once things go quiet: each trigger pushes it back by `quietMs`,
 * but never further than `maxWaitMs` after the first trigger, so a host that
 * never stops emitting events is still evaluated.
 */
export class Debouncer {
  readonly #fn: () => void;
  readonly #quietMs: number;
  readonly #maxWaitMs: number;
  #timer: NodeJS.Timeout | undefined;
  #first: number | null = null;

  constructor(fn: () => void, opts: { quietMs: number; maxWaitMs: number }) {
    this.#fn = fn;
    this.#quietMs = opts.quietMs;
    this.#maxWaitMs = opts.maxWaitMs;
  }

  trigger(): void {
    const now = Date.now();
    this.#first ??= now;
    clearTimeout(this.#timer);
    const wait = Math.min(this.#quietMs, Math.max(0, this.#first + this.#maxWaitMs - now));
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#first = null;
      this.#fn();
    }, wait);
    this.#timer.unref?.();
  }

  get pending(): boolean {
    return this.#timer !== undefined;
  }

  cancel(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#first = null;
  }
}

/** Container events that can change what the rules see. */
export const WATCHED_EVENTS = ["create", "start", "update", "destroy", "rename"] as const;
const WATCHED = new Set<string>(WATCHED_EVENTS);
/** Is this event one that can change what the rules see (the rest only change a container's state)? */
export const isPostureEvent = (action: string) => WATCHED.has(action);

/**
 * Also followed, for the UI only: a container's state changing (counts on the
 * overview, the containers list). The posture rules ignore these.
 */
export const STATE_EVENTS = ["die", "stop", "kill", "pause", "unpause", "restart", "health_status"] as const;

export interface ContainerEvent {
  action: string;
  id: string;
}

/**
 * Follows one environment's Docker events, reconnecting with backoff. Events
 * missed while disconnected are covered by `onConnect`, which the evaluator
 * uses to re-evaluate.
 */
export class EventWatcher {
  readonly #client: DockerClient;
  readonly #onEvent: (event: ContainerEvent) => void;
  readonly #onConnect: () => void;
  readonly #log: (message: string) => void;
  readonly #minBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #filters: DockerFilters;
  readonly #label: string;
  #backoffMs: number;
  #abort: AbortController | null = null;
  #sleep: { timer: NodeJS.Timeout; resolve: () => void } | null = null;
  #stopped = false;
  #done: Promise<void> = Promise.resolve();
  connected = false;

  constructor(deps: {
    client: DockerClient;
    onEvent: (event: ContainerEvent) => void;
    onConnect: () => void;
    log?: (message: string) => void;
    minBackoffMs?: number;
    maxBackoffMs?: number;
    /** Default: the container events posture watches. */
    filters?: DockerFilters;
    /** Log prefix, e.g. "posture" or "scanner". */
    label?: string;
  }) {
    this.#filters = deps.filters ?? { type: ["container"], event: [...WATCHED_EVENTS] };
    this.#label = deps.label ?? "posture";
    this.#client = deps.client;
    this.#onEvent = deps.onEvent;
    this.#onConnect = deps.onConnect;
    this.#log = deps.log ?? (() => {});
    this.#minBackoffMs = deps.minBackoffMs ?? 1_000;
    this.#maxBackoffMs = deps.maxBackoffMs ?? 30_000;
    this.#backoffMs = this.#minBackoffMs;
  }

  start(): void {
    this.#done = this.#loop();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#abort?.abort();
    if (this.#sleep) {
      clearTimeout(this.#sleep.timer);
      this.#sleep.resolve();
    }
    await this.#done;
  }

  async #loop(): Promise<void> {
    while (!this.#stopped) {
      const abort = new AbortController();
      this.#abort = abort;
      try {
        const stream = await withTimeout(
          this.#client.getEvents({ filters: this.#filters, abortSignal: abort.signal }),
        );
        if (this.#stopped) {
          (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
          break;
        }
        this.connected = true;
        this.#backoffMs = this.#minBackoffMs;
        this.#onConnect();
        await this.#consume(stream, abort.signal);
      } catch (error) {
        if (!this.#stopped) this.#log(`[${this.#label}] events stream failed: ${(error as Error).message}`);
      } finally {
        this.connected = false;
      }
      if (this.#stopped) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.#backoffMs);
        timer.unref?.();
        this.#sleep = { timer, resolve };
      });
      this.#sleep = null;
      this.#backoffMs = Math.min(this.#backoffMs * 2, this.#maxBackoffMs);
    }
  }

  #consume(stream: NodeJS.ReadableStream, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      let buffer = "";
      const done = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
        done();
      };
      signal.addEventListener("abort", onAbort);
      stream.on("data", (chunk: Buffer | string) => {
        buffer += chunk.toString();
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf("\n");
          if (!line) continue;
          try {
            const event = JSON.parse(line) as { Action?: string; status?: string; Actor?: { ID?: string }; id?: string };
            const action = event.Action ?? event.status ?? "";
            const id = event.Actor?.ID ?? event.id ?? "";
            if (action && id) this.#onEvent({ action, id });
          } catch {
            // Not JSON: ignore the line.
          }
        }
      });
      stream.on("end", done);
      stream.on("close", done);
      stream.on("error", done);
    });
  }
}
