import { existsSync, readFileSync } from "node:fs";
import { type ParsedReport, parseTrivyReport } from "../modules/scanner/report.ts";
import { TRIVY_EXPECTED_VERSION, type TrivyDbMeta, TrivyError, type TrivyRunner, type TrivyScanResult, type TrivyVersion } from "../modules/scanner/trivy.ts";

export const emptyReport = (): ParsedReport => ({ imageId: null, repoTags: [], repoDigests: [], os: "alpine 3.10.0", eosl: true, vulnerabilities: [], secrets: [] });

const meta = (updatedAt: string): TrivyDbMeta => ({ version: 2, updatedAt: new Date(updatedAt), nextUpdate: null, downloadedAt: new Date(updatedAt) });

export interface FakeScanCall {
  tarPath: string;
  tmpDir: string;
  /** What the exported tar held when Trivy "read" it. */
  tar: string | null;
}

/** A scriptable Trivy: reports per image id (read from the fake tar), DB state, failures, delays. */
export class FakeTrivy implements TrivyRunner {
  readonly bin = "/fake/trivy";
  installed = true;
  version_ = TRIVY_EXPECTED_VERSION;
  db: TrivyDbMeta | null = meta("2026-12-01T06:00:00Z");
  javaDb: TrivyDbMeta | null = null;
  /**
   * Report per image id; anything else gets an empty report. A string is raw
   * Trivy JSON (with `__INPUT__` for the tar path), parsed like the real runner.
   */
  readonly reports = new Map<string, ParsedReport | string>();
  /** Thrown by the next scans (shifted per call). */
  readonly failures: TrivyError[] = [];
  /** Scans wait this long (honouring the abort signal). */
  delayMs = 0;
  /** Scans wait for this promise, if set (honouring the abort signal). */
  gate: Promise<void> | null = null;
  /** downloadDb() fails with this message when set. */
  downloadError: string | null = null;
  /** Called by downloadDb on success: what the DB looks like afterwards. */
  nextDb: string | null = null;
  readonly calls: FakeScanCall[] = [];
  readonly downloads: ("db" | "java")[] = [];
  running = 0;
  maxRunning = 0;

  async version(): Promise<TrivyVersion> {
    if (!this.installed) throw new TrivyError("not_installed", "Trivy isn't installed (/fake/trivy not found). Run scripts/install-trivy.sh or set TRIVY_BIN.");
    return { version: this.version_, db: this.db, javaDb: this.javaDb };
  }

  async scan({ tarPath, tmpDir, signal }: { tarPath: string; tmpDir: string; signal: AbortSignal }): Promise<TrivyScanResult> {
    const tar = existsSync(tarPath) ? readFileSync(tarPath, "utf8") : null;
    this.calls.push({ tarPath, tmpDir, tar });
    this.running += 1;
    this.maxRunning = Math.max(this.maxRunning, this.running);
    try {
      const wait = async (p: Promise<void>) =>
        new Promise<void>((resolve, reject) => {
          if (signal.aborted) return reject(new TrivyError("aborted", "Cancelled"));
          signal.addEventListener("abort", () => reject(new TrivyError("aborted", "Cancelled")), { once: true });
          void p.then(resolve);
        });
      if (this.delayMs) await wait(new Promise((r) => setTimeout(r, this.delayMs)));
      if (this.gate) await wait(this.gate);
      const failure = this.failures.shift();
      if (failure) throw failure;
      if (!this.db) throw new TrivyError("db_missing", "--skip-db-update cannot be specified on the first run");
      const imageId = tar?.replace(/^fake-tar:/, "") ?? "";
      const report = this.reports.get(imageId) ?? emptyReport();
      if (typeof report === "string") return { report: parseTrivyReport(report.replaceAll("__INPUT__", tarPath), tarPath), durationMs: 1 };
      return { report: structuredClone(report), durationMs: 1 };
    } finally {
      this.running -= 1;
    }
  }

  async downloadDb(kind: "db" | "java"): Promise<void> {
    this.downloads.push(kind);
    if (this.downloadError) throw new TrivyError("failed", this.downloadError);
    const at = this.nextDb ?? "2026-12-01T06:00:00Z";
    if (kind === "db") this.db = meta(at);
    else this.javaDb = meta(at);
  }
}
