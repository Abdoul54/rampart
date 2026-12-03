import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { setPriority } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type ParsedReport, parseTrivyReport, ReportParseError } from "./report.ts";

/** Must match scripts/trivy.lock (a test checks it). */
export const TRIVY_EXPECTED_VERSION = "0.76.2";

/** Largest report read from Trivy's stdout. */
const MAX_REPORT_BYTES = 256 * 1024 * 1024;
/** DB downloads can be slow on small links. */
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
/** Below normal: scans must not starve the API or the workloads. */
const SCAN_NICE = 10;

export type TrivyErrorCode = "not_installed" | "db_missing" | "java_db_missing" | "timeout" | "aborted" | "failed";

export class TrivyError extends Error {
  readonly code: TrivyErrorCode;
  constructor(code: TrivyErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface TrivyDbMeta {
  version: number | null;
  updatedAt: Date | null;
  nextUpdate: Date | null;
  downloadedAt: Date | null;
}

export interface TrivyVersion {
  version: string;
  db: TrivyDbMeta | null;
  javaDb: TrivyDbMeta | null;
}

export interface TrivyScanResult {
  report: ParsedReport;
  durationMs: number;
}

/** What the scanner needs from Trivy; tests swap in a fake. */
export interface TrivyRunner {
  readonly bin: string;
  version(): Promise<TrivyVersion>;
  scan(input: { tarPath: string; tmpDir: string; signal: AbortSignal }): Promise<TrivyScanResult>;
  downloadDb(kind: "db" | "java"): Promise<void>;
}

export interface TrivyOptions {
  bin: string;
  cacheDir: string;
  offlineScan: boolean;
  dbRepository: string | null;
  javaDbRepository: string | null;
  /** Per-scan limit, also passed to Trivy's own --timeout. */
  timeoutMs: number;
  spawn?: typeof nodeSpawn;
}

/** The pinned dev install from scripts/install-trivy.sh, if present; else `trivy` on PATH. */
export function defaultTrivyBin(): string {
  const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../../..");
  const dev = join(repoRoot, ".tools", "trivy", TRIVY_EXPECTED_VERSION, "trivy");
  return existsSync(dev) ? dev : "trivy";
}

/** Only what Trivy needs: no DOCKER_HOST (it reads a tar), none of Bulkhead's secrets. */
function trivyEnv(home: string, tmpDir: string): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: home, TMPDIR: tmpDir, LANG: "C.UTF-8" };
  // Corporate proxies for the DB download.
  for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return env;
}

/** The useful part of Trivy's stderr: the FATAL/ERROR line, without timestamps. */
export function trivyErrorText(stderr: string): string {
  const lines = stderr.split("\n").map((l) => l.replace(/^\S+Z\s+(?:FATAL|ERROR|WARN|INFO)\s+/, "").trim());
  const fatal = stderr.split("\n").findIndex((l) => /\b(FATAL|ERROR)\b/.test(l));
  const text = (fatal >= 0 ? lines.slice(fatal) : lines.slice(-5)).filter(Boolean).join(" ");
  return text.replace(/\s+/g, " ").slice(0, 600) || "Trivy failed without a message";
}

export function classifyTrivyError(stderr: string): TrivyErrorCode {
  if (/cannot skip downloading Java DB|Unable to initialize the Java DB/i.test(stderr)) return "java_db_missing";
  if (/--skip-db-update cannot be specified on the first run|vulnerability DB .*not found|DB error/i.test(stderr)) return "db_missing";
  return "failed";
}

function parseMeta(raw: unknown): TrivyDbMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const date = (v: unknown) => (typeof v === "string" && !v.startsWith("0001-") ? new Date(v) : null);
  return {
    version: typeof m.Version === "number" ? m.Version : null,
    updatedAt: date(m.UpdatedAt),
    nextUpdate: date(m.NextUpdate),
    downloadedAt: date(m.DownloadedAt),
  };
}

/**
 * Runs the Trivy binary without a shell. Scans read an exported image tar
 * (`--input`), never the Docker socket; the layer cache stays in memory (an
 * on-disk cache would keep secret-scan matches); DBs are only updated by
 * downloadDb(), never during a scan.
 */
export class Trivy implements TrivyRunner {
  readonly bin: string;
  readonly #o: TrivyOptions;
  readonly #spawn: typeof nodeSpawn;

  constructor(options: TrivyOptions) {
    this.bin = options.bin;
    this.#o = options;
    this.#spawn = options.spawn ?? nodeSpawn;
  }

  #common(): string[] {
    return ["--cache-dir", this.#o.cacheDir, "--skip-version-check", "--disable-telemetry", "--quiet"];
  }

  async version(): Promise<TrivyVersion> {
    const { stdout } = await this.#run(["version", "--format", "json", "--cache-dir", this.#o.cacheDir], { timeoutMs: 30_000 });
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(stdout) as Record<string, unknown>;
    } catch {
      throw new TrivyError("failed", "`trivy version` didn't print JSON");
    }
    return { version: String(json.Version ?? "unknown"), db: parseMeta(json.VulnerabilityDB), javaDb: parseMeta(json.JavaDB) };
  }

  async scan({ tarPath, tmpDir, signal }: { tarPath: string; tmpDir: string; signal: AbortSignal }): Promise<TrivyScanResult> {
    const started = Date.now();
    const args = [
      "image",
      "--input",
      tarPath,
      "--format",
      "json",
      "--scanners",
      "vuln,secret",
      "--cache-backend",
      "memory",
      "--skip-db-update",
      "--skip-java-db-update",
      "--timeout",
      `${Math.ceil(this.#o.timeoutMs / 1000)}s`,
      ...(this.#o.offlineScan ? ["--offline-scan"] : []),
      ...this.#common(),
    ];
    const { stdout } = await this.#run(args, { timeoutMs: this.#o.timeoutMs, signal, tmpDir, nice: true, maxStdout: MAX_REPORT_BYTES });
    try {
      return { report: parseTrivyReport(stdout, tarPath), durationMs: Date.now() - started };
    } catch (error) {
      throw new TrivyError("failed", error instanceof ReportParseError ? error.message : "Couldn't read Trivy's report");
    }
  }

  async downloadDb(kind: "db" | "java"): Promise<void> {
    const repo = kind === "db" ? this.#o.dbRepository : this.#o.javaDbRepository;
    const args = [
      "image",
      kind === "db" ? "--download-db-only" : "--download-java-db-only",
      ...(repo ? [kind === "db" ? "--db-repository" : "--java-db-repository", repo] : []),
      ...this.#common(),
    ];
    await this.#run(args, { timeoutMs: DOWNLOAD_TIMEOUT_MS, nice: true });
  }

  #run(
    args: string[],
    opts: { timeoutMs: number; signal?: AbortSignal; tmpDir?: string; nice?: boolean; maxStdout?: number },
  ): Promise<{ stdout: string }> {
    return new Promise((resolvePromise, reject) => {
      if (opts.signal?.aborted) {
        reject(new TrivyError("aborted", "Cancelled"));
        return;
      }
      const home = join(this.#o.cacheDir, "home");
      const tmpDir = opts.tmpDir ?? join(this.#o.cacheDir, "tmp");
      try {
        // Trivy fails ("stat …/tmp: no such file") if its HOME or TMPDIR is missing.
        for (const dir of [home, tmpDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
      } catch (e) {
        reject(new TrivyError("failed", `Can't create Trivy's working directories under ${this.#o.cacheDir}: ${(e as Error).message}`));
        return;
      }
      const child = this.#spawn(this.bin, args, {
        // Deliberately not process.env: no NODE_ENV, no secrets, no DOCKER_HOST.
        env: trivyEnv(home, tmpDir) as NodeJS.ProcessEnv,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
      if (opts.nice && child.pid) {
        try {
          setPriority(child.pid, SCAN_NICE);
        } catch {
          // Not permitted here: run at normal priority.
        }
      }
      const out: Buffer[] = [];
      let outBytes = 0;
      let err = "";
      let settled = false;
      let killedFor: TrivyErrorCode | null = null;
      const max = opts.maxStdout ?? 4 * 1024 * 1024;

      const kill = (why: TrivyErrorCode) => {
        if (killedFor || child.exitCode !== null) return;
        killedFor = why;
        child.kill("SIGTERM");
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }, 5_000).unref();
      };
      const timer = setTimeout(() => kill("timeout"), opts.timeoutMs);
      timer.unref();
      const onAbort = () => kill("aborted");
      opts.signal?.addEventListener("abort", onAbort);

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        fn();
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes > max) {
          kill("failed");
          return;
        }
        out.push(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        // Keep the tail only.
        err = (err + chunk.toString()).slice(-16_384);
      });
      child.on("error", (error: NodeJS.ErrnoException) =>
        finish(() =>
          reject(
            error.code === "ENOENT"
              ? new TrivyError("not_installed", `Trivy isn't installed (${this.bin} not found). Run scripts/install-trivy.sh or set TRIVY_BIN.`)
              : new TrivyError("failed", error.message),
          ),
        ),
      );
      child.on("close", (code) =>
        finish(() => {
          if (killedFor === "timeout") reject(new TrivyError("timeout", `Timed out after ${Math.round(opts.timeoutMs / 60_000)} min`));
          else if (killedFor === "aborted") reject(new TrivyError("aborted", "Cancelled"));
          else if (killedFor === "failed") reject(new TrivyError("failed", "Trivy's report is too large"));
          else if (code !== 0) reject(new TrivyError(classifyTrivyError(err), trivyErrorText(err)));
          else resolvePromise({ stdout: Buffer.concat(out).toString("utf8") });
        }),
      );
    });
  }
}
