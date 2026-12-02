import { spawn } from "node:child_process";

/** Longest a single compose command may run (pulls can be slow). */
export const COMPOSE_TIMEOUT_MS = 30 * 60_000;
/** Validation and version checks. */
export const COMPOSE_QUICK_TIMEOUT_MS = 30_000;
/** Output lines longer than this are cut. */
export const MAX_OUTPUT_LINE = 2000;

export interface ComposeRunOptions {
  /** Docker endpoint of the environment (unix:///... or tcp://...). */
  endpoint: string;
  /** Compose project name: the stack's name. */
  project: string;
  /** Folder holding compose.yml (and .env when the stack has one). */
  dir: string;
  /** Compose subcommand and its flags, e.g. ["up", "-d"]. */
  args: string[];
  onLine?: (line: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ComposeResult {
  exitCode: number | null;
  /** Set when compose couldn't run at all, or was stopped. */
  error?: string;
}

export interface ComposeRunner {
  run(opts: ComposeRunOptions): Promise<ComposeResult>;
  /** The compose plugin's version, or null when it isn't installed. */
  version(): Promise<string | null>;
}

/**
 * The environment compose runs with. Deliberately minimal: compose
 * interpolates `${VAR}` from its own environment, so passing the API's
 * environment would let a compose file copy BETTER_AUTH_SECRET (or anything
 * else in it) into a container. Only what the docker CLI needs is kept.
 */
export function composeEnv(endpoint: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = endpoint ? { DOCKER_HOST: endpoint } : {};
  for (const key of ["PATH", "HOME", "DOCKER_CONFIG", "TMPDIR", "LANG"] as const) {
    const value = base[key];
    if (value) env[key] = value;
  }
  return env;
}

/** The minimal env is deliberate; some typings (Next's) require NODE_ENV on ProcessEnv. */
function asProcessEnv(env: Record<string, string>): NodeJS.ProcessEnv {
  return env as unknown as NodeJS.ProcessEnv;
}

/** Full argv after the docker binary. The project and folder are ours; nothing goes through a shell. */
export function composeArgs(opts: Pick<ComposeRunOptions, "project" | "dir" | "args">): string[] {
  return [
    "compose",
    "--ansi",
    "never",
    "--progress",
    "plain",
    "--project-name",
    opts.project,
    "--project-directory",
    opts.dir,
    "--file",
    `${opts.dir}/compose.yml`,
    ...opts.args,
  ];
}

/** Splits a byte stream into lines (\n, \r\n or progress-style \r), each capped. */
export class OutputLines {
  #rest = "";
  readonly #emit: (line: string) => void;

  constructor(emit: (line: string) => void) {
    this.#emit = emit;
  }

  push(chunk: Buffer | string): void {
    const parts = (this.#rest + chunk.toString()).split(/\r\n|\n|\r/);
    this.#rest = parts.pop() ?? "";
    if (this.#rest.length > MAX_OUTPUT_LINE) {
      this.#emit(this.#rest.slice(0, MAX_OUTPUT_LINE));
      this.#rest = "";
    }
    for (const line of parts) this.#emit(line.slice(0, MAX_OUTPUT_LINE));
  }

  end(): void {
    if (this.#rest) this.#emit(this.#rest.slice(0, MAX_OUTPUT_LINE));
    this.#rest = "";
  }
}

/** Runs the real `docker compose` binary. */
export class CliComposeRunner implements ComposeRunner {
  readonly #docker: string;

  constructor(docker = "docker") {
    this.#docker = docker;
  }

  run(opts: ComposeRunOptions): Promise<ComposeResult> {
    return new Promise((resolve) => {
      if (opts.signal?.aborted) {
        resolve({ exitCode: null, error: "Stopped before it started" });
        return;
      }
      const child = spawn(this.#docker, composeArgs(opts), {
        env: asProcessEnv(composeEnv(opts.endpoint)),
        cwd: opts.dir,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
      const lines = new OutputLines((line) => opts.onLine?.(line));
      child.stdout.on("data", (d: Buffer) => lines.push(d));
      child.stderr.on("data", (d: Buffer) => lines.push(d));

      let reason: string | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      const stop = (why: string) => {
        if (reason || child.exitCode !== null) return;
        reason = why;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), 10_000);
        killTimer.unref();
      };
      const timer = setTimeout(() => stop("Timed out"), opts.timeoutMs ?? COMPOSE_TIMEOUT_MS);
      const onAbort = () => stop("Stopped: Bulkhead is shutting down");
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      let spawnError: string | undefined;
      child.on("error", (error: NodeJS.ErrnoException) => {
        spawnError = error.code === "ENOENT" ? `${this.#docker} isn't installed` : error.message;
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        clearTimeout(killTimer);
        opts.signal?.removeEventListener("abort", onAbort);
        lines.end();
        const error = spawnError ?? reason;
        resolve(error ? { exitCode: code, error } : { exitCode: code });
      });
    });
  }

  async version(): Promise<string | null> {
    return new Promise((resolve) => {
      const child = spawn(this.#docker, ["compose", "version", "--short"], {
        env: asProcessEnv(composeEnv("")),
        stdio: ["ignore", "pipe", "ignore"],
        shell: false,
        timeout: COMPOSE_QUICK_TIMEOUT_MS,
      });
      let out = "";
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();
      });
      child.on("error", () => resolve(null));
      child.on("close", (code) => resolve(code === 0 && out.trim() ? out.trim().slice(0, 40) : null));
    });
  }
}
