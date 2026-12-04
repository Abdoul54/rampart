import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from "node:child_process";

/** The one spawn signature used here (tests pass a fake). */
export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export type ChildState = "starting" | "up" | "restarting" | "stopped";

export interface SupervisorOptions {
  /** Shown in log lines, e.g. "web". */
  name: string;
  command: string;
  args: readonly string[];
  /** The child's whole environment (nothing is inherited). */
  env: Record<string, string>;
  cwd?: string;
  /** Resolves true once the child serves requests; polled while starting. */
  ready: () => Promise<boolean>;
  readyPollMs?: number;
  /** First restart delay; doubles per consecutive crash up to maxBackoffMs. */
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  /** A run at least this long counts as stable: the next crash restarts after initialBackoffMs again. */
  stableAfterMs?: number;
  /** Not up for this long (a crash loop, a hang at start) → unhealthy. */
  unhealthyAfterMs?: number;
  spawn?: SpawnFn;
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * Keeps one child process running: the Next.js standalone server, next to
 * the API in the Bulkhead image (instead of s6-overlay, which needs a writable
 * /run; the image runs non-root on a read-only root filesystem).
 *
 * - spawned without a shell, with an explicit environment;
 * - restarted after a crash with exponential backoff, reset after a stable run;
 * - stop() sends SIGTERM, then SIGKILL after a deadline;
 * - state()/healthy() feed /api/health.
 */
export class ChildSupervisor {
  readonly #o: Required<Omit<SupervisorOptions, "cwd">> & { cwd?: string };
  #child: ChildProcess | null = null;
  #state: ChildState = "stopped";
  #stopping = false;
  #crashes = 0;
  #restarts = 0;
  #startedAt = 0;
  /** Since when the child hasn't been up (null while it is). */
  #downSince: number | null = null;
  #timer: NodeJS.Timeout | undefined;
  #exited: Promise<void> = Promise.resolve();

  constructor(options: SupervisorOptions) {
    this.#o = {
      readyPollMs: 250,
      initialBackoffMs: 1_000,
      maxBackoffMs: 30_000,
      stableAfterMs: 60_000,
      unhealthyAfterMs: 60_000,
      spawn: nodeSpawn,
      now: Date.now,
      log: (line) => console.log(line),
      ...options,
    };
  }

  state(): ChildState {
    return this.#state;
  }

  get restarts(): number {
    return this.#restarts;
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  /** False once the child has been down longer than unhealthyAfterMs (or is stopped). */
  healthy(): boolean {
    if (this.#state === "up") return true;
    if (this.#state === "stopped" || this.#downSince === null) return false;
    return this.#o.now() - this.#downSince < this.#o.unhealthyAfterMs;
  }

  start(): void {
    if (this.#child || this.#stopping) return;
    this.#downSince ??= this.#o.now();
    this.#spawn();
  }

  #spawn(): void {
    const { name } = this.#o;
    this.#state = "starting";
    this.#startedAt = this.#o.now();
    // Cast: Next augments ProcessEnv with a required NODE_ENV when web type-checks this file.
    const options: SpawnOptions = { env: this.#o.env as NodeJS.ProcessEnv, stdio: ["ignore", "inherit", "inherit"], shell: false };
    if (this.#o.cwd) options.cwd = this.#o.cwd;
    const child = this.#o.spawn(this.#o.command, [...this.#o.args], options);
    this.#child = child;
    let settle!: () => void;
    this.#exited = new Promise((resolve) => (settle = resolve));
    child.once("exit", (code, signal) => {
      settle();
      this.#onExit(child, code, signal);
    });
    child.once("error", (error) => {
      this.#o.log(`[${name}] ${child.pid === undefined ? "failed to start" : "error"}: ${error.message}`);
      // A spawn failure (e.g. ENOENT) emits no "exit": treat it as one.
      if (child.pid === undefined) {
        settle();
        this.#onExit(child, null, null);
      }
    });
    void this.#waitReady(child);
  }

  async #waitReady(child: ChildProcess): Promise<void> {
    while (this.#child === child && this.#state === "starting") {
      if (await this.#o.ready().catch(() => false)) {
        if (this.#child === child && this.#state === "starting") {
          this.#state = "up";
          this.#downSince = null;
          this.#o.log(`[${this.#o.name}] up (pid ${child.pid})`);
        }
        return;
      }
      await new Promise((r) => setTimeout(r, this.#o.readyPollMs));
    }
  }

  #onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#child !== child) return;
    this.#child = null;
    if (this.#stopping) {
      this.#state = "stopped";
      return;
    }
    const ranMs = this.#o.now() - this.#startedAt;
    this.#crashes = ranMs >= this.#o.stableAfterMs ? 1 : this.#crashes + 1;
    const delay = Math.min(this.#o.initialBackoffMs * 2 ** (this.#crashes - 1), this.#o.maxBackoffMs);
    this.#state = "restarting";
    this.#downSince ??= this.#o.now();
    this.#o.log(`[${this.#o.name}] exited (${signal ?? `code ${code}`}) after ${Math.round(ranMs / 1000)} s; restarting in ${delay} ms`);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#stopping) return;
      this.#restarts++;
      this.#spawn();
    }, delay);
  }

  /** SIGTERM the child, SIGKILL it after timeoutMs; no restarts afterwards. */
  async stop(timeoutMs = 2_000): Promise<void> {
    this.#stopping = true;
    clearTimeout(this.#timer);
    const child = this.#child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.#state = "stopped";
      return;
    }
    child.kill("SIGTERM");
    const killer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    await this.#exited;
    clearTimeout(killer);
    this.#state = "stopped";
  }
}

/** Ready when the server answers anything over HTTP (a redirect counts). */
export function httpReady(url: string, timeoutMs = 1_000): () => Promise<boolean> {
  return async () => {
    const res = await fetch(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel();
    return true;
  };
}
