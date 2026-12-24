import type { Server } from "node:http";
import type { Db } from "@rampart/db";
import type { SocketRegistry } from "./ws/registry.ts";
import type { ChildSupervisor } from "./supervisor.ts";

/** Docker's default stop timeout is 10 s; everything must be done well before it. */
export const SHUTDOWN_BUDGET_MS = 9_000;

export interface ShutdownDeps {
  /** Every listener (internal HTTP, public HTTPS, public HTTP). */
  servers: Pick<Server, "close" | "closeIdleConnections" | "closeAllConnections">[];
  /** Stop timers and watchers (health checks, socket revalidation, sweeps, evaluations). */
  stopBackground: () => void | Promise<void>;
  sockets: Pick<SocketRegistry, "closeAll">;
  /** Aborts running scans (their rows go back to "queued") and kills Trivy. */
  scanner: { stop(): Promise<void> };
  /** Compose, pull and bulk jobs: aborted, then given time to record their outcome. */
  jobs: { abortAll(): void; settle(ms: number): Promise<unknown> }[];
  ui?: Pick<ChildSupervisor, "stop"> | null;
  db: Db;
  exit: (code: number) => void;
  log?: (line: string) => void;
  now?: () => number;
  /** Per-step caps (ms). */
  limits?: Partial<typeof DEFAULT_LIMITS>;
  budgetMs?: number;
}

const DEFAULT_LIMITS = {
  /** Open sockets: exec sessions kill their shell in the container and write exec.ended. */
  sockets: 3_000,
  /** Scans and compose/pull jobs (in parallel with sockets). */
  work: 3_500,
  /** The UI server: SIGTERM, then SIGKILL. */
  ui: 2_000,
};

/** Resolves when `p` settles or after `ms`, whichever comes first; never rejects. */
async function capped(p: Promise<unknown>, ms: number): Promise<"done" | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), ms)));
  try {
    return await Promise.race([p.then(() => "done" as const, () => "done" as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * SIGTERM/SIGINT handling. In order, each step capped so the whole thing
 * fits in Docker's stop timeout:
 * 1. stop accepting connections, abort scans (back to queued), stop background
 *    work;
 * 2. close every socket (reason server_shutdown; exec sessions end with
 *    "api_shutdown" after killing their shell) and compose/pull jobs, in
 *    parallel;
 * 3. stop the UI server;
 * 4. drop remaining HTTP connections;
 * 5. checkpoint the WAL (a consistent single-file DB for backups) and close it:
 *    audit rows are written synchronously, so every row written by now is on disk;
 * 6. exit 0. A hard deadline exits 1 if something hangs.
 * A second signal while shutting down is ignored.
 */
export function createShutdown(deps: ShutdownDeps): (signal: string) => Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const now = deps.now ?? Date.now;
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  let running: Promise<void> | null = null;

  return (signal) => {
    if (running) {
      log(`[api] ${signal} received again: already shutting down`);
      return running;
    }
    running = (async () => {
      const started = now();
      log(`[api] ${signal} received, shutting down`);
      const deadline = setTimeout(() => {
        log(`[api] shutdown took longer than ${deps.budgetMs ?? SHUTDOWN_BUDGET_MS} ms: exiting now`);
        deps.exit(1);
      }, deps.budgetMs ?? SHUTDOWN_BUDGET_MS);
      deadline.unref();

      // 1. No new connections; idle keep-alive connections go now.
      for (const server of deps.servers) {
        server.close();
        server.closeIdleConnections();
      }
      // The scanner first: the background work closes the agents' tunnels, and a scan cut by that hasn't failed.
      const scans = deps.scanner.stop();
      await capped(Promise.resolve(deps.stopBackground()), 1_000);

      // 2. Sockets, scans and jobs.
      for (const j of deps.jobs) j.abortAll();
      const [sockets, work] = await Promise.all([
        capped(deps.sockets.closeAll(), limits.sockets),
        capped(Promise.all([scans, ...deps.jobs.map((j) => j.settle(limits.work))]), limits.work),
      ]);
      if (sockets === "timeout") log("[api] some sockets didn't finish closing in time");
      if (work === "timeout") log("[api] some scans or jobs didn't stop in time; they're recorded as interrupted at the next start");

      // 3. The UI server.
      if (deps.ui) await capped(deps.ui.stop(limits.ui), limits.ui + 500);

      // 4. Whatever HTTP is still open (long requests).
      for (const server of deps.servers) server.closeAllConnections();

      // 5. Database.
      try {
        deps.db.$client.pragma("wal_checkpoint(TRUNCATE)");
      } catch (error) {
        log(`[api] WAL checkpoint failed: ${(error as Error).message}`);
      }
      deps.db.$client.close();

      clearTimeout(deadline);
      log(`[api] shutdown complete in ${now() - started} ms`);
      deps.exit(0);
    })();
    return running;
  };
}
