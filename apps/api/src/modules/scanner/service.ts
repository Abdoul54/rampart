import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { and, desc, eq, gte, inArray, isNotNull, isNull, ne, type Db, schema, sql } from "@rampart/db";
import type { CveAcceptanceRow, EnvironmentRow, ScanRow, VulnerabilityRow } from "@rampart/db";
import type { ImageScanFacts } from "@rampart/policy";
import {
  type AcceptVulnInput,
  advisoryUrl,
  type BulkResult,
  type CriticalCveSummary,
  type CveImageHit,
  emptyCounts5,
  type ImageScanDetail,
  type ImageSecretView,
  type ImageVulnRow,
  imageRepositories,
  type InitialScanProgress,
  type NewCriticalCve,
  type ScannerStatus,
  type ScanSummary,
  type ScanTrigger,
  type ScanView,
  type SeverityCounts5,
  type TrivyDbStatus,
  type VulnAcceptance,
  type VulnerabilitiesResponse,
  type VulnerabilityView,
  type VulnQuery,
  type VulnSeverity,
  VULN_SEVERITIES,
  type WaitingScan,
} from "@rampart/shared";
import type { ScannerConfig } from "../../env.ts";
import { dockerMessage } from "../../lib/docker-call.ts";
import { AppError, errors } from "../../lib/errors.ts";
import { writeAudit } from "../audit/service.ts";
import { type BulkActor, bulkNow } from "../bulk/items.ts";
import type { NotificationFact } from "../notifications/facts.ts";
import { DOCKER_TIMEOUT_MS, type DockerClient, type DockerClients, withTimeout } from "../environments/docker.ts";
import type { EnvironmentService } from "../environments/service.ts";
import { Debouncer, EventWatcher } from "../posture/events.ts";
import { PRIORITY, type Priority, type QueueTask, ScanQueue } from "./queue.ts";
import type { ParsedReport } from "./report.ts";
import { TRIVY_EXPECTED_VERSION, type TrivyDbMeta, TrivyError, type TrivyRunner } from "./trivy.ts";

type Json = Record<string, unknown>;

/** Image events that can bring a new image id onto the host. */
export const SCAN_EVENTS = ["pull", "tag", "load", "import"] as const;
/** Vulnerability rows are kept for this many finished scans per image; older scans keep their summary. */
export const DETAIL_SCANS_KEPT = 3;
/** The daily sweep runs at most this often. */
const SWEEP_MIN_INTERVAL_MS = 20 * 3_600_000;
/** An agent's connection may drop this often during a scan: each time it goes back to the queue. */
export const MAX_LOST_CONNECTIONS = 3;
const LINK_SETTLE_MS = 1_000;
/** Headroom on top of the image size before exporting it. */
const FREE_SPACE_MARGIN = 512 * 1024 * 1024;
const VERSION_CACHE_MS = 60_000;
/** A socket proxy answers 403 for API sections it doesn't allow. Scans read the image: GET /images/{id}/json and /images/{id}/get. */
export const PROXY_IMAGES_MESSAGE = "The Docker socket proxy refuses image access: allow it with IMAGES=1 on the proxy (read-only; POST can stay 0)";

const PRIORITY_OF: Record<ScanTrigger, Priority> = {
  manual: PRIORITY.high,
  pull: PRIORITY.high,
  event: PRIORITY.normal,
  sweep: PRIORITY.normal,
  initial: PRIORITY.low,
};

export interface ScanActor {
  id: string;
}

interface DbState {
  meta: TrivyDbMeta | null;
  state: TrivyDbStatus["state"];
  lastAttemptAt: Date | null;
  error: string | null;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const sevRank = (s: VulnSeverity) => VULN_SEVERITIES.indexOf(s);
const duration = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);

/**
 * Image scanning with Trivy. Docker stays the source of truth for images:
 * lists are read live and joined to the latest scan of each image id. A scan
 * exports the image from the environment's daemon to a temp tar (so Trivy
 * itself never touches Docker), runs Trivy on it, and stores the allowlisted
 * results. The temp dir is always removed.
 */
export class ScannerService {
  readonly #db: Db;
  readonly #environments: EnvironmentService;
  readonly #clients: DockerClients;
  readonly #trivy: TrivyRunner;
  readonly #config: ScannerConfig;
  readonly #now: () => Date;
  readonly #log: (message: string) => void;
  readonly queue: ScanQueue;
  readonly #db_: DbState = { meta: null, state: "missing", lastAttemptAt: null, error: null };
  readonly #javaDb: DbState & { needed: boolean } = { meta: null, state: "missing", lastAttemptAt: null, error: null, needed: false };
  #version: { at: number; version: string | null; error: string | null } | null = null;
  #updating: Promise<void> | null = null;
  readonly #initial = new Map<string, { keys: Set<string>; done: Set<string> }>();
  /** Environments whose images in use were looked at since Rampart started. */
  readonly #initialRun = new Set<string>();
  readonly #namesFilled = new Set<string>();
  readonly #watchers = new Map<string, { endpoint: string; watcher: EventWatcher; debouncer: Debouncer; pending: Set<string> }>();
  #timers: NodeJS.Timeout[] = [];
  #stopped = false;
  /** Called with the environments whose image findings may have changed (posture re-evaluates). */
  onFindingsChanged: (envIds: string[]) => void = () => {};
  /** New fixable critical CVEs, new secrets, failing DB updates (notifications). */
  notify: (fact: NotificationFact) => void = () => {};
  /** An agent's live connection (another object after a reconnect), or null: its scans wait for one. */
  agentLink: (envId: string) => object | null = () => this;
  /** The environment's agent was revoked: nothing will connect for its scans. */
  agentRevoked: (envId: string) => boolean = () => false;

  constructor(deps: {
    db: Db;
    environments: EnvironmentService;
    clients: DockerClients;
    trivy: TrivyRunner;
    config: ScannerConfig;
    now?: () => Date;
    log?: (message: string) => void;
  }) {
    this.#db = deps.db;
    this.#environments = deps.environments;
    this.#clients = deps.clients;
    this.#trivy = deps.trivy;
    this.#config = deps.config;
    this.#now = deps.now ?? (() => new Date());
    this.#log = deps.log ?? ((m) => console.log(m));
    this.queue = new ScanQueue({ concurrency: deps.config.concurrency, lowConcurrency: 1 });
  }

  // ---------------------------------------------------------------- lifecycle

  /** Recover from a restart, then: DB updates, the initial scan, image events, the daily sweep. */
  async start(opts: { firstDelayMs?: number; syncMs?: number } = {}): Promise<void> {
    this.#stopped = false;
    await this.#sweepTempDirs();
    this.#recover();
    const first = opts.firstDelayMs ?? 5_000;
    const fail = (e: unknown) => this.#log(`[scanner] ${(e as Error).message}`);
    const tick = () => this.#maintenance().catch(fail);
    const sync = () => this.syncEnvironments().catch(fail);
    // The initial scan claims never-scanned images (low priority) before the first
    // maintenance tick can sweep them up at normal priority.
    const t1 = setTimeout(() => void sync().then(tick), first);
    const t2 = setInterval(() => void tick(), this.#config.dbUpdateIntervalMs);
    const t3 = setInterval(() => void sync(), opts.syncMs ?? 60_000);
    this.#timers = [t1, t2, t3];
    for (const t of this.#timers) t.unref();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    for (const t of this.#timers) clearTimeout(t);
    this.#timers = [];
    const watchers = [...this.#watchers.values()];
    this.#watchers.clear();
    for (const w of watchers) w.debouncer.cancel();
    await Promise.all(watchers.map((w) => w.watcher.stop()));
    // Running scans are aborted; their rows go back to "queued" and run after the restart.
    await this.queue.stop();
  }

  /**
   * Scans cut short by a crash failed; queued ones are queued again (an
   * agent's wait for it to reconnect, however often Rampart restarts).
   */
  #recover(): void {
    const now = this.#now();
    this.#dropRevoked();
    this.#db
      .update(schema.scans)
      .set({ status: "failed", finishedAt: now, error: "Interrupted: Rampart restarted during the scan" })
      .where(eq(schema.scans.status, "scanning"))
      .run();
    const queued = this.#db.select().from(schema.scans).where(eq(schema.scans.status, "queued")).orderBy(schema.scans.queuedAt).all();
    for (const row of queued) {
      if (this.queue.has(row.imageId)) {
        // Two queued rows for one image (shouldn't happen): keep the first.
        this.#db.update(schema.scans).set({ status: "failed", finishedAt: now, error: "Duplicate" }).where(eq(schema.scans.id, row.id)).run();
        continue;
      }
      if (row.trigger === "initial") this.#trackInitial(row.environmentId, row.imageId);
      this.queue.add(this.#task(row.environmentId, row.imageId, row.trigger, row.id));
    }
  }

  /**
   * A queue entry. Images on an agent's host are exported over its tunnel:
   * one at a time per agent, and only a manual or pull-triggered scan goes
   * ahead of the low lane (events and sweeps there wait behind local work).
   */
  #task(envId: string, imageId: string, trigger: ScanTrigger, scanId: string): QueueTask {
    const agent = this.#isAgent(envId);
    const priority = agent && PRIORITY_OF[trigger] !== PRIORITY.high ? PRIORITY.low : PRIORITY_OF[trigger];
    return {
      key: imageId,
      priority,
      owner: envId,
      run: (signal) => this.#execute(scanId, signal),
      ...(agent ? { group: `agent:${envId}`, ready: () => !this.#awaitsAgent(envId) } : {}),
    };
  }

  #isAgent(envId: string): boolean {
    return this.#environments.get(envId)?.type === "agent";
  }

  /** The environment's scans can't start: they're on an agent's host, and it isn't connected. */
  #awaitsAgent(envId: string): boolean {
    return this.#isAgent(envId) && this.agentLink(envId) === null;
  }

  /** An agent connected (or left): start what waited for it. */
  agentChanged(): void {
    this.queue.poke();
  }

  /**
   * The agent was revoked or the environment deleted: its queued scans go,
   * and with them their claim on the image (another host may scan it). A
   * running one ends by itself. Returns how many were dropped.
   */
  dropEnvironment(envId: string): number {
    this.queue.dropOwner(envId);
    // An agent enrolled here later gets its initial scan.
    this.#initial.delete(envId);
    this.#initialRun.delete(envId);
    this.#namesFilled.delete(envId);
    return this.#db.delete(schema.scans).where(and(eq(schema.scans.environmentId, envId), eq(schema.scans.status, "queued"))).run().changes;
  }

  /** Agents revoked behind the running server's back (its identity rotated from the command line). */
  #dropRevoked(): void {
    for (const env of this.#environments.list()) {
      if (env.type !== "agent" || !this.agentRevoked(env.id)) continue;
      const dropped = this.dropEnvironment(env.id);
      if (dropped) this.#log(`[scanner] ${JSON.stringify(env.name)}: dropped ${dropped} scan(s) waiting for an agent that was revoked`);
    }
  }

  /** Environments whose images can be looked at now. */
  #online(): EnvironmentRow[] {
    return this.#environments.list().filter((e) => e.status === "online" && !this.agentRevoked(e.id));
  }

  #waitingForAgents(): ScanRow[] {
    const queued = this.#db.select().from(schema.scans).where(eq(schema.scans.status, "queued")).orderBy(schema.scans.queuedAt).all();
    return queued.filter((row) => this.#awaitsAgent(row.environmentId));
  }

  /** An image whose scan waits for an agent may be on a host that is there: that one scans it. */
  async #takeOver(online: Iterable<EnvironmentRow>): Promise<void> {
    if (!this.#waitingForAgents().length) return;
    for (const env of online) {
      if (this.#awaitsAgent(env.id)) continue;
      const images = await withTimeout(this.#clients.get(env).listImages({ all: false })).catch(() => [] as Json[]);
      const here = new Map(images.map((i) => [str(i.Id), strs(i.RepoTags).find((t) => !t.startsWith("<none>")) ?? null]));
      for (const row of this.#waitingForAgents()) if (here.has(row.imageId)) this.request(env.id, row.imageId, row.trigger, { ref: here.get(row.imageId) ?? null });
    }
  }

  /** Leftover exports from a crash. Only our own scan-* dirs are touched. */
  async #sweepTempDirs(): Promise<void> {
    await mkdir(this.#config.tmpDir, { recursive: true, mode: 0o700 });
    for (const name of await readdir(this.#config.tmpDir).catch(() => [] as string[])) {
      if (/^scan-[A-Za-z0-9]+$/.test(name)) await rm(join(this.#config.tmpDir, name), { recursive: true, force: true });
    }
  }

  /** Periodic: refresh the DBs, then the daily sweep if the DB moved on. */
  async #maintenance(): Promise<void> {
    if (this.#stopped) return;
    if (!this.#config.skipDbUpdate) await this.updateDb({ manual: false });
    else await this.refreshVersion(true);
    await this.#maybeSweep();
  }

  /** Watch image events and run the initial scan for every online environment. */
  async syncEnvironments(): Promise<void> {
    if (this.#stopped) return;
    this.#dropRevoked();
    const online = new Map(this.#online().map((e) => [e.id, e]));
    for (const [envId, w] of this.#watchers) {
      const env = online.get(envId);
      if (!env || env.endpoint !== w.endpoint) {
        this.#watchers.delete(envId);
        w.debouncer.cancel();
        await w.watcher.stop();
      }
    }
    for (const env of online.values()) {
      if (!this.#watchers.has(env.id)) {
        const pending = new Set<string>();
        const debouncer = new Debouncer(() => void this.#onImageEvents(env.id, pending), { quietMs: 2_000, maxWaitMs: 10_000 });
        const watcher = new EventWatcher({
          client: this.#clients.get(env),
          filters: { type: ["image"], event: [...SCAN_EVENTS] },
          label: "scanner",
          onEvent: (e) => {
            pending.add(e.id);
            debouncer.trigger();
          },
          onConnect: () => {},
          log: this.#log,
        });
        this.#watchers.set(env.id, { endpoint: env.endpoint, watcher, debouncer, pending });
        watcher.start();
      }
      if (!this.#namesFilled.has(env.id)) await this.#fillNames(env).catch((e: unknown) => this.#log(`[scanner] image names: ${(e as Error).message}`));
      if (!this.#initialRun.has(env.id)) await this.queueInitial(env.id).catch((e: unknown) => this.#log(`[scanner] initial scan: ${(e as Error).message}`));
    }
    await this.#takeOver(online.values());
    this.queue.poke();
  }

  /**
   * Names for scans that have none, from the image's own tags, once per start.
   * The upgrade to 0.8.1 cleared the ones older versions may have got wrong.
   */
  async #fillNames(env: EnvironmentRow): Promise<void> {
    const unnamed = and(eq(schema.scans.environmentId, env.id), isNull(schema.scans.imageRef));
    const ids = new Set(this.#db.selectDistinct({ id: schema.scans.imageId }).from(schema.scans).where(unnamed).all().map((r) => r.id));
    if (ids.size) {
      const images = await withTimeout(this.#clients.get(env).listImages({ all: false }), DOCKER_TIMEOUT_MS);
      this.#db.transaction((tx) => {
        for (const image of images) {
          const tag = strs(image.RepoTags).find((t) => !t.startsWith("<none>"));
          if (tag && ids.has(str(image.Id))) tx.update(schema.scans).set({ imageRef: tag }).where(and(unnamed, eq(schema.scans.imageId, str(image.Id)))).run();
        }
      }, { behavior: "immediate" });
    }
    this.#namesFilled.add(env.id);
  }

  async #onImageEvents(envId: string, pending: Set<string>): Promise<void> {
    const refs = [...pending];
    pending.clear();
    const env = this.#environments.get(envId);
    if (!env || this.#stopped) return;
    const client = this.#clients.get(env);
    // Each image under its own name: what was pulled, or its tag when the event only has the id.
    const found = new Map<string, string | null>();
    for (const ref of refs) {
      const image = await withTimeout(client.getImage(ref).inspect()).catch(() => null);
      const id = str(image?.Id);
      if (id && !found.get(id)) found.set(id, ref.startsWith("sha256:") ? (strs(image?.RepoTags)[0] ?? null) : ref);
    }
    // Deleted or revoked while Docker was asked?
    if (this.#stopped || !this.#environments.get(envId) || this.agentRevoked(envId)) return;
    for (const [id, ref] of found) this.request(envId, id, "event", { ref });
  }

  /** Startup: queue every in-use image that has never been scanned, at the lowest priority. */
  async queueInitial(envId: string): Promise<InitialScanProgress | null> {
    const env = this.#environments.require(envId);
    const client = this.#clients.get(env);
    const containers = await withTimeout(client.listContainers({ all: true }));
    const names = imagesInUse(containers);
    const inUse = [...names.keys()];
    const tracked = this.#initial.get(envId) ?? { keys: new Set<string>(), done: new Set<string>() };
    this.#initial.set(envId, tracked);
    this.#initialRun.add(envId);
    const scanned = this.#latestDoneByImage(inUse);
    const last = this.#latestByImage(inUse, { cancelled: true });
    for (const imageId of inUse) {
      // Cancelled by a user: not asked for again just because Rampart or the agent came back.
      if (scanned.has(imageId) || this.queue.has(imageId) || last.get(imageId)?.status === "cancelled") continue;
      tracked.keys.add(imageId);
      this.request(envId, imageId, "initial", { ref: names.get(imageId) ?? null });
    }
    return this.initialProgress(envId);
  }

  #trackInitial(envId: string, imageId: string): void {
    const tracked = this.#initial.get(envId) ?? { keys: new Set<string>(), done: new Set<string>() };
    tracked.keys.add(imageId);
    this.#initial.set(envId, tracked);
  }

  initialProgress(envId: string): InitialScanProgress | null {
    const t = this.#initial.get(envId);
    if (!t || t.keys.size === 0 || t.done.size >= t.keys.size) return null;
    return { total: t.keys.size, done: t.done.size };
  }

  /** At most daily, after the DB updated: rescan in-use images scanned on an older DB (or never). */
  async #maybeSweep(): Promise<void> {
    const dbAt = this.#db_.meta?.updatedAt;
    if (!dbAt || this.#stopped) return;
    const last = this.#db
      .select({ at: schema.scans.queuedAt })
      .from(schema.scans)
      .where(eq(schema.scans.trigger, "sweep"))
      .orderBy(desc(schema.scans.queuedAt), desc(sql`rowid`))
      .limit(1)
      .get();
    if (last && this.#now().getTime() - last.at.getTime() < SWEEP_MIN_INTERVAL_MS) return;
    await this.sweep();
  }

  /** Queue in-use images whose latest scan is older than the current DB. Returns how many were queued. */
  async sweep(): Promise<number> {
    let queued = 0;
    for (const env of this.#online()) {
      const containers = await withTimeout(this.#clients.get(env).listContainers({ all: true })).catch(() => [] as Json[]);
      for (const [imageId, ref] of imagesInUse(containers)) {
        // Already queued (e.g. by the initial scan): leave it in its lane, don't promote it.
        if (!this.queue.has(imageId) && this.#needsScan(imageId)) {
          this.request(env.id, imageId, "sweep", { ref });
          queued += 1;
        }
      }
    }
    return queued;
  }

  // ---------------------------------------------------------------- requests

  /** The newest finished scan is current: done, on the current DB (or the DB date is unknown). */
  #needsScan(imageId: string): boolean {
    const latest = this.#latestDoneByImage([imageId]).get(imageId);
    if (!latest) return true;
    const dbAt = this.#db_.meta?.updatedAt;
    return Boolean(dbAt && (!latest.dbUpdatedAt || latest.dbUpdatedAt.getTime() < dbAt.getTime()));
  }

  /**
   * Queue a scan of an image, deduplicated by image id. Without `force`, an
   * image already scanned on the current DB isn't scanned again (CLAUDE.md
   * rule 3). Returns the queued (or current) scan.
   */
  request(
    envId: string,
    imageId: string,
    trigger: ScanTrigger,
    opts: { actor?: ScanActor | null; force?: boolean; ref?: string | null } = {},
  ): { scan: ScanRow; outcome: "queued" | "already_queued" | "current" } {
    this.#environments.require(envId);
    if (this.agentRevoked(envId)) throw errors.conflict("This environment's agent was revoked: enroll one to scan its images");
    const active = this.#db
      .select()
      .from(schema.scans)
      .where(and(eq(schema.scans.imageId, imageId), inArray(schema.scans.status, ["queued", "scanning"])))
      .get();
    if (active && this.queue.has(imageId)) {
      const priority = PRIORITY_OF[trigger];
      if (active.status === "queued" && active.environmentId !== envId && this.#awaitsAgent(active.environmentId) && !this.#awaitsAgent(envId)) {
        // The image is the same on this host, which can be asked now.
        const goesFirst = priority < PRIORITY_OF[active.trigger] ? trigger : active.trigger;
        this.queue.remove(imageId);
        this.#db
          .update(schema.scans)
          .set({ environmentId: envId, trigger: goesFirst, requestedBy: opts.actor?.id ?? active.requestedBy, imageRef: opts.ref ?? null, lostConnections: 0 })
          .where(eq(schema.scans.id, active.id))
          .run();
        this.queue.add(this.#task(envId, imageId, goesFirst, active.id));
        return { scan: this.#scanRow(active.id) ?? active, outcome: "queued" };
      }
      if (active.status === "queued" && priority < PRIORITY_OF[active.trigger]) {
        this.#db.update(schema.scans).set({ trigger, requestedBy: opts.actor?.id ?? active.requestedBy }).where(eq(schema.scans.id, active.id)).run();
      }
      this.queue.add(this.#task(active.environmentId, imageId, trigger, active.id));
      return { scan: this.#scanRow(active.id) ?? active, outcome: "already_queued" };
    }
    if (!opts.force && !this.#needsScan(imageId)) {
      const latest = this.#latestDoneByImage([imageId]).get(imageId);
      if (latest) return { scan: latest, outcome: "current" };
    }
    const row: ScanRow = {
      id: randomUUID(),
      environmentId: envId,
      imageId,
      imageRef: opts.ref ?? this.#lastName(envId, imageId),
      repositories: [],
      repoDigests: [],
      scanner: "trivy",
      scannerVersion: null,
      dbUpdatedAt: null,
      status: "queued",
      trigger,
      requestedBy: opts.actor?.id ?? null,
      queuedAt: this.#now(),
      startedAt: null,
      finishedAt: null,
      error: null,
      lostConnections: 0,
      summary: null,
    };
    this.#db.insert(schema.scans).values(row).run();
    if (trigger === "initial") this.#trackInitial(envId, imageId);
    this.queue.add(this.#task(envId, imageId, trigger, row.id));
    return { scan: row, outcome: "queued" };
  }

  /** "Scan now", with the image's tag: a scan that waits is listed by it. */
  async requestNow(envId: string, imageId: string, actor: ScanActor): Promise<{ scan: ScanRow; outcome: "queued" | "already_queued" | "current" }> {
    const env = this.#environments.require(envId);
    const ref = await withTimeout(this.#clients.get(env).getImage(imageId).inspect(), 2_000)
      .then((image) => strs(image.RepoTags)[0] ?? null)
      .catch(() => null);
    return this.request(envId, imageId, "manual", { actor, force: true, ref });
  }

  /** What an image was called at its last scan in this environment: its host may be away, so it can't always be asked. */
  #lastName(envId: string, imageId: string): string | null {
    const named = and(eq(schema.scans.environmentId, envId), eq(schema.scans.imageId, imageId), isNotNull(schema.scans.imageRef));
    return this.#db.select({ ref: schema.scans.imageRef }).from(schema.scans).where(named).orderBy(desc(schema.scans.queuedAt)).limit(1).get()?.ref ?? null;
  }

  /** After a pull through Rampart: scan the pulled image first. */
  onPulled(envId: string, imageId: string, ref: string, actor: ScanActor | null): void {
    try {
      this.request(envId, imageId, "pull", { actor, ref });
    } catch (error) {
      this.#log(`[scanner] couldn't queue ${ref}: ${(error as Error).message}`);
    }
  }

  /** The environment's queued scans, in the order they'll run. From the database: its host may be away. */
  waiting(envId: string): WaitingScan[] {
    this.#environments.require(envId);
    const rows = this.#db.select().from(schema.scans).where(and(eq(schema.scans.environmentId, envId), eq(schema.scans.status, "queued"))).orderBy(schema.scans.queuedAt).all();
    const names = this.#names(rows.map((r) => r.requestedBy));
    const order = new Map(this.queue.waitingKeys().map((key, i) => [key, i]));
    const at = (r: ScanRow) => order.get(r.imageId) ?? order.size;
    const waitingForAgent = this.#awaitsAgent(envId);
    return rows.sort((a, b) => at(a) - at(b)).map((r) => ({ ...this.#view(r, names), waitingForAgent }));
  }

  /** Take scans out of the environment's queue, on a user's word. One that runs already is left to finish. */
  cancelWaiting(envId: string, imageIds: string[], actor: BulkActor, bulk: string): BulkResult {
    const env = this.#environments.require(envId);
    const rows = new Map(
      this.#db
        .select()
        .from(schema.scans)
        .where(and(eq(schema.scans.environmentId, env.id), inArray(schema.scans.imageId, imageIds), inArray(schema.scans.status, ["queued", "scanning"])))
        .all()
        .map((r) => [r.imageId, r]),
    );
    return bulkNow(imageIds, {
      db: this.#db,
      bulk,
      action: "scans.cancel",
      targetType: "image",
      envId: env.id,
      actor,
      now: this.#now,
      itemOf: (id) => ({ id, name: rows.get(id)?.imageRef ?? id.slice(0, 19) }),
      metadata: (id) => {
        const row = rows.get(id);
        return row ? { scanId: row.id, trigger: row.trigger, ref: row.imageRef } : {};
      },
      each: (id) => {
        const row = rows.get(id);
        if (!row) return { skip: "Not waiting any more", metadata: {} };
        if (row.status === "scanning" || this.queue.isRunning(id)) return { skip: "Already running", metadata: {} };
        this.queue.remove(id);
        this.#db.update(schema.scans).set({ status: "cancelled", finishedAt: this.#now() }).where(eq(schema.scans.id, row.id)).run();
        for (const tracked of this.#initial.values()) tracked.keys.delete(id);
        return { metadata: {} };
      },
    });
  }

  #scanRow(id: string): ScanRow | undefined {
    return this.#db.select().from(schema.scans).where(eq(schema.scans.id, id)).get();
  }

  /** Why scans can't run right now, or null. */
  unavailable(): string | null {
    if (this.#version?.error) return this.#version.error;
    if (!this.#db_.meta?.updatedAt) {
      if (this.#db_.state === "updating") return "Downloading the vulnerability database…";
      if (this.#config.skipDbUpdate) return "No vulnerability database: updates are off (TRIVY_SKIP_DB_UPDATE); put a DB in the data dir's trivy/db";
      return this.#db_.error ? `Vulnerability database unavailable: ${this.#db_.error}` : "The vulnerability database hasn't been downloaded yet";
    }
    return null;
  }

  // ---------------------------------------------------------------- running a scan

  /** Did the agent's connection end during this step? The tunnel may notice a moment after the request that broke. */
  async #lostAgent(envId: string, link: object | null): Promise<boolean> {
    for (let waited = 0; link !== null && this.agentLink(envId) === link; waited += 100) {
      if (waited >= LINK_SETTLE_MS || this.#stopped) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  }

  /** Resolves to "again" when the scan goes back to the queue: its agent's connection was lost. */
  async #execute(scanId: string, queueSignal: AbortSignal): Promise<void | "again"> {
    const row = this.#scanRow(scanId);
    if (row?.status !== "queued") return;
    const env = this.#environments.get(row.environmentId);
    const started = this.#now();
    this.#db.update(schema.scans).set({ status: "scanning", startedAt: started }).where(eq(schema.scans.id, scanId)).run();
    const signal = AbortSignal.any([queueSignal, AbortSignal.timeout(this.#config.timeoutMs)]);
    const link = env?.type === "agent" ? this.agentLink(env.id) : null;
    let dir: string | null = null;
    let later = false;
    try {
      if (!env) throw new ScanFailure("The environment was deleted");
      await this.refreshVersion();
      const why = this.unavailable();
      if (why) throw new ScanFailure(why);
      const client = this.#clients.get(env);
      const inspect = await withTimeout(client.getImage(row.imageId).inspect()).catch((error: unknown) => {
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 404) throw new ScanFailure("The image is no longer on this host");
        if (status === 403) throw new ScanFailure(PROXY_IMAGES_MESSAGE);
        throw new DockerFailure(`Docker: ${dockerMessage(error)}`);
      });
      const tags = strs(inspect.RepoTags).filter((t) => !t.startsWith("<none>"));
      const digests = strs(inspect.RepoDigests);
      const size = typeof inspect.Size === "number" ? inspect.Size : 0;
      // Over an agent's tunnel, the export crosses the network: capped.
      const cap = env.type === "agent" ? this.#config.agentExportMaxBytes : null;
      if (cap !== null && size > cap) throw new ScanFailure(tooLargeForAgent(size, cap));
      await this.#checkFreeSpace(size);
      dir = await mkdtemp(join(this.#config.tmpDir, "scan-"));
      const tarPath = join(dir, "image.tar");
      await this.#export(client, row.imageId, tarPath, signal, cap);
      const report = await this.#runTrivy(tarPath, dir, signal);
      this.#store(row, report, { tags, digests });
      this.#log(`[scanner] ${tags[0] ?? row.imageId.slice(0, 19)}: ${report.vulnerabilities.length} vulnerabilities, ${report.secrets.length} secrets`);
    } catch (error) {
      const cut = env?.type === "agent" && error instanceof DockerFailure && !this.#stopped;
      const revoked = cut && this.agentRevoked(env.id);
      const lost = cut && !revoked && (await this.#lostAgent(env.id, link)) ? row.lostConnections + 1 : 0;
      if (this.#stopped) {
        // Picked up again after the restart. (Shutting down also closes the tunnels: that isn't a lost connection.)
        later = true;
        this.#db.update(schema.scans).set({ status: "queued", startedAt: null }).where(eq(schema.scans.id, scanId)).run();
      } else if (lost && lost <= MAX_LOST_CONNECTIONS) {
        later = true;
        this.#db.update(schema.scans).set({ status: "queued", startedAt: null, lostConnections: lost }).where(eq(schema.scans.id, scanId)).run();
        this.#log(`[scanner] ${row.imageRef ?? row.imageId.slice(0, 19)}: the agent's connection was lost, waiting for it (${lost} of ${MAX_LOST_CONNECTIONS})`);
        return "again";
      } else {
        // The per-scan limit aborts whatever step was running (export or Trivy).
        const timedOut = !queueSignal.aborted && signal.aborted;
        const message = timedOut
          ? `Timed out after ${duration(this.#config.timeoutMs)}`
          : revoked
            ? "The agent was revoked during the scan"
            : lost
              ? `The agent lost its connection during the scan ${lost} times. Last error: ${(error as Error).message}`
              : error instanceof ScanFailure || error instanceof TrivyError
            ? error.message
            : `Scan failed: ${(error as Error).message}`;
        this.#db
          .update(schema.scans)
          .set({ status: "failed", finishedAt: this.#now(), error: message.slice(0, 600) })
          .where(eq(schema.scans.id, scanId))
          .run();
        this.#log(`[scanner] ${row.imageRef ?? row.imageId.slice(0, 19)} failed: ${message}`);
      }
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
      if (!later) {
        // Scans go by image: one done anywhere is done for every environment that waited for it.
        for (const t of this.#initial.values()) if (t.keys.has(row.imageId)) t.done.add(row.imageId);
        this.#notify();
      }
    }
  }

  async #checkFreeSpace(imageSize: number): Promise<void> {
    await mkdir(this.#config.tmpDir, { recursive: true, mode: 0o700 });
    const fs = await statfs(this.#config.tmpDir).catch(() => null);
    if (!fs) return;
    const free = Number(fs.bavail) * Number(fs.bsize);
    const needed = Math.ceil(imageSize * 1.1) + FREE_SPACE_MARGIN;
    if (free < needed) {
      throw new ScanFailure(`Not enough free space in ${this.#config.tmpDir} to export the image (needs about ${Math.ceil(needed / 1024 ** 2)} MiB)`);
    }
  }

  async #export(client: DockerClient, imageId: string, tarPath: string, signal: AbortSignal, cap: number | null): Promise<void> {
    let stream: NodeJS.ReadableStream;
    try {
      stream = await withTimeout(client.getImage(imageId).get(), 60_000);
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 403) {
        throw new ScanFailure(PROXY_IMAGES_MESSAGE);
      }
      throw new DockerFailure(`Couldn't export the image from Docker: ${dockerMessage(error)}`);
    }
    // The tar is a little larger than the image (headers, manifest): stop well past the cap, not at it.
    const limit = cap === null ? null : Math.ceil(cap * 1.1) + 16 * 1024 ** 2;
    let bytes = 0;
    const counted = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (limit !== null && bytes > limit) return done(new ScanFailure(tooLargeForAgent(bytes, cap ?? 0)));
        done(null, chunk);
      },
    });
    try {
      await pipeline(stream, counted, createWriteStream(tarPath, { mode: 0o600 }), { signal });
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof ScanFailure) throw error;
      throw new DockerFailure(`Exporting the image failed: ${(error as Error).message.slice(0, 200)}`);
    }
  }

  /** Trivy, fetching the Java DB first if an image needs it and updates are allowed. */
  async #runTrivy(tarPath: string, dir: string, signal: AbortSignal): Promise<ParsedReport> {
    try {
      return (await this.#trivy.scan({ tarPath, tmpDir: dir, signal })).report;
    } catch (error) {
      if (!(error instanceof TrivyError) || error.code !== "java_db_missing") throw error;
      this.#javaDb.needed = true;
      if (this.#config.skipDbUpdate) {
        throw new ScanFailure("This image has Java archives, which need the Java DB: updates are off (TRIVY_SKIP_DB_UPDATE). Provide it via TRIVY_JAVA_DB_REPOSITORY or the data dir.");
      }
      await this.updateDb({ manual: false, kinds: ["java"] });
      if (!this.#javaDb.meta) throw new ScanFailure(`This image has Java archives, and the Java DB couldn't be downloaded: ${this.#javaDb.error ?? "unknown error"}`);
      return (await this.#trivy.scan({ tarPath, tmpDir: dir, signal })).report;
    }
  }

  #store(row: ScanRow, report: ParsedReport, image: { tags: string[]; digests: string[] }): void {
    const counts = emptyCounts5();
    const fixable = emptyCounts5();
    for (const v of report.vulnerabilities) {
      counts[v.severity] += 1;
      if (v.fixedVersion) fixable[v.severity] += 1;
    }
    const summary: ScanSummary = { counts, fixable, secrets: report.secrets.length, os: report.os, eosl: report.eosl };
    const now = this.#now();
    // What the previous scan of this image already reported isn't news.
    const previous = this.#db
      .select({ id: schema.scans.id })
      .from(schema.scans)
      .where(and(eq(schema.scans.environmentId, row.environmentId), eq(schema.scans.imageId, row.imageId), eq(schema.scans.status, "done")))
      .orderBy(desc(schema.scans.finishedAt), desc(sql`rowid`))
      .get();
    const knownCves = new Set(
      previous
        ? this.#db
            .select({ cveId: schema.vulnerabilities.cveId, pkg: schema.vulnerabilities.pkgName })
            .from(schema.vulnerabilities)
            .where(and(eq(schema.vulnerabilities.scanId, previous.id), eq(schema.vulnerabilities.severity, "critical")))
            .all()
            .map((v) => `${v.cveId}\n${v.pkg}`)
        : [],
    );
    const knownSecrets = new Set(
      previous
        ? this.#db
            .select({ path: schema.imageSecrets.path, ruleId: schema.imageSecrets.ruleId })
            .from(schema.imageSecrets)
            .where(eq(schema.imageSecrets.scanId, previous.id))
            .all()
            .map((v) => `${v.path}\n${v.ruleId}`)
        : [],
    );
    this.#db.transaction(
      (tx) => {
        const chunk = 200;
        for (let i = 0; i < report.vulnerabilities.length; i += chunk) {
          tx.insert(schema.vulnerabilities)
            .values(report.vulnerabilities.slice(i, i + chunk).map((v) => ({ id: randomUUID(), scanId: row.id, ...v })))
            .run();
        }
        if (report.secrets.length) {
          tx.insert(schema.imageSecrets)
            .values(report.secrets.map((s) => ({ id: randomUUID(), scanId: row.id, ...s })))
            .run();
        }
        tx.update(schema.scans)
          .set({
            status: "done",
            finishedAt: now,
            error: null,
            summary,
            imageRef: row.imageRef ?? image.tags[0] ?? null,
            repositories: imageRepositories([...image.tags, ...image.digests]),
            repoDigests: image.digests,
            scannerVersion: this.#version?.version ?? null,
            dbUpdatedAt: this.#db_.meta?.updatedAt ?? null,
          })
          .where(eq(schema.scans.id, row.id))
          .run();
        this.#markSeen(tx, row.environmentId, [row.id], now);
        // Keep detail rows for the newest few scans of this image; older ones keep their summary.
        const older = tx
          .select({ id: schema.scans.id })
          .from(schema.scans)
          .where(and(eq(schema.scans.imageId, row.imageId), eq(schema.scans.status, "done")))
          .orderBy(desc(schema.scans.finishedAt), desc(sql`rowid`))
          .all()
          .slice(DETAIL_SCANS_KEPT)
          .map((r) => r.id);
        if (older.length) {
          tx.delete(schema.vulnerabilities).where(inArray(schema.vulnerabilities.scanId, older)).run();
          tx.delete(schema.imageSecrets).where(inArray(schema.imageSecrets.scanId, older)).run();
        }
      },
      { behavior: "immediate" },
    );
    try {
      this.#notifyScan(row, report, image, knownCves, knownSecrets);
    } catch (error) {
      this.#log(`[scanner] notifying failed: ${(error as Error).message}`);
    }
  }

  #notifyScan(row: ScanRow, report: ParsedReport, image: { tags: string[]; digests: string[] }, knownCves: Set<string>, knownSecrets: Set<string>): void {
    const imageRef = row.imageRef ?? image.tags[0] ?? null;
    const repositories = imageRepositories([...image.tags, ...image.digests]);
    const accepted = this.#activeAcceptances(row.environmentId);
    const seen = new Set<string>();
    const cves = report.vulnerabilities
      .filter((v) => v.severity === "critical" && v.fixedVersion && !knownCves.has(`${v.cveId}\n${v.pkgName}`))
      .filter((v) => !this.#acceptanceFor(accepted, repositories, v.cveId))
      .filter((v) => {
        const key = `${v.cveId}\n${v.pkgName}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((v) => ({ cveId: v.cveId, pkg: v.pkgName, installed: v.installedVersion, fixed: v.fixedVersion ?? "" }));
    if (cves.length) this.notify({ type: "cve.fixable_critical", envId: row.environmentId, imageId: row.imageId, imageRef, cves });
    const secrets = report.secrets
      .filter((s) => !knownSecrets.has(`${s.path}\n${s.ruleId}`))
      .map((s) => ({ path: s.path, title: s.title, category: s.category }));
    if (secrets.length) this.notify({ type: "image.secret", envId: row.environmentId, imageId: row.imageId, imageRef, secrets });
  }

  #notify(): void {
    try {
      this.onFindingsChanged(this.#online().map((e) => e.id));
    } catch {
      // Posture re-evaluation is best effort.
    }
  }

  // ---------------------------------------------------------------- Trivy and its DBs

  /** Trivy's version and DB metadata, cached for a minute. */
  async refreshVersion(force = false): Promise<void> {
    if (!force && this.#version && Date.now() - this.#version.at < VERSION_CACHE_MS) return;
    try {
      const v = await this.#trivy.version();
      this.#version = { at: Date.now(), version: v.version, error: null };
      this.#db_.meta = v.db?.updatedAt ? v.db : null;
      if (this.#db_.meta && this.#db_.state === "missing") this.#db_.state = "ok";
      this.#javaDb.meta = v.javaDb?.updatedAt ? v.javaDb : null;
      if (this.#javaDb.meta) {
        this.#javaDb.needed = true;
        if (this.#javaDb.state === "missing") this.#javaDb.state = "ok";
      }
    } catch (error) {
      this.#version = { at: Date.now(), version: null, error: error instanceof TrivyError ? error.message : `Trivy: ${(error as Error).message}` };
    }
  }

  /**
   * Download or refresh the DBs. Concurrent calls share one run. Automatic
   * updates write a system audit row when the DB changed or an update failed.
   */
  updateDb(opts: { manual: boolean; kinds?: ("db" | "java")[] }): Promise<void> {
    if (this.#updating) return this.#updating;
    const kinds = opts.kinds ?? (this.#javaDb.needed ? ["db", "java"] : ["db"]);
    this.#updating = (async () => {
      await this.refreshVersion(true);
      if (this.#version?.error) return;
      for (const kind of kinds) {
        const state = kind === "db" ? this.#db_ : this.#javaDb;
        const before = state.meta?.updatedAt?.getTime() ?? null;
        const wasError = state.state === "error";
        state.state = "updating";
        state.lastAttemptAt = this.#now();
        try {
          await this.#trivy.downloadDb(kind);
          state.error = null;
          await this.refreshVersion(true);
          state.state = state.meta ? "ok" : "missing";
          const after = state.meta?.updatedAt?.getTime() ?? null;
          if (!opts.manual && after !== before) this.#auditDb(kind, "success", { updatedAt: iso(state.meta?.updatedAt) });
        } catch (error) {
          state.error = error instanceof TrivyError ? error.message : (error as Error).message;
          state.state = "error";
          this.#log(`[scanner] ${kind === "db" ? "vulnerability" : "Java"} DB update failed: ${state.error}`);
          if (!opts.manual && !wasError) {
            this.#auditDb(kind, "error", { error: state.error.slice(0, 300) });
            this.notify({ type: "scanner.db_update_failed", kind, error: state.error });
          }
          if (opts.manual) throw new AppError(502, "internal", `The ${kind === "db" ? "vulnerability" : "Java"} DB update failed: ${state.error}`);
        }
      }
    })().finally(() => {
      this.#updating = null;
    });
    return this.#updating;
  }

  #auditDb(kind: "db" | "java", outcome: "success" | "error", metadata: Json): void {
    writeAudit(this.#db, {
      action: "scanner.db_update",
      userId: null,
      targetType: "scanner",
      targetRef: kind === "db" ? "trivy-db" : "trivy-java-db",
      envId: null,
      ip: null,
      metadata: { actor: "system", outcome, ...metadata },
    });
  }

  async status(): Promise<ScannerStatus> {
    await this.refreshVersion();
    const dbView = (s: DbState): TrivyDbStatus => ({
      state: s.state === "ok" && !s.meta ? "missing" : s.state,
      version: s.meta?.version ?? null,
      updatedAt: iso(s.meta?.updatedAt),
      nextUpdate: iso(s.meta?.nextUpdate),
      downloadedAt: iso(s.meta?.downloadedAt),
      lastAttemptAt: iso(s.lastAttemptAt),
      error: s.error,
    });
    const rows = (ids: string[]) =>
      ids.length ? this.#db.select().from(schema.scans).where(and(inArray(schema.scans.imageId, ids), inArray(schema.scans.status, ["queued", "scanning"]))).all() : [];
    const running = rows(this.queue.runningKeys());
    const waitingKeys = this.queue.waitingKeys();
    const waiting = new Map(rows(waitingKeys).map((r) => [r.imageId, r]));
    return {
      trivy: {
        installed: this.#version?.version !== null && this.#version?.version !== undefined,
        path: this.#trivy.bin,
        version: this.#version?.version ?? null,
        expectedVersion: TRIVY_EXPECTED_VERSION,
        error: this.#version?.error ?? null,
      },
      db: dbView(this.#db_),
      javaDb: { ...dbView(this.#javaDb), needed: this.#javaDb.needed },
      settings: {
        concurrency: this.#config.concurrency,
        timeoutMinutes: Math.round(this.#config.timeoutMs / 60_000),
        offlineScan: this.#config.offlineScan,
        skipDbUpdate: this.#config.skipDbUpdate,
        dbRepository: this.#config.dbRepository,
        javaDbRepository: this.#config.javaDbRepository,
      },
      queue: {
        running: running.map((r) => ({ scanId: r.id, imageId: r.imageId, imageRef: r.imageRef, trigger: r.trigger, startedAt: iso(r.startedAt) ?? iso(r.queuedAt) ?? "" })),
        queued: waitingKeys.flatMap((k) => {
          const r = waiting.get(k);
          if (!r) return [];
          const waitingFor = this.#awaitsAgent(r.environmentId) ? (this.#environments.get(r.environmentId)?.name ?? null) : null;
          return [{ scanId: r.id, imageId: r.imageId, imageRef: r.imageRef, trigger: r.trigger, waitingFor }];
        }),
      },
      unavailable: this.unavailable(),
    };
  }

  // ---------------------------------------------------------------- reads

  #latestDoneByImage(imageIds: string[]): Map<string, ScanRow> {
    const out = new Map<string, ScanRow>();
    if (!imageIds.length) return out;
    for (let i = 0; i < imageIds.length; i += 500) {
      const rows = this.#db
        .select()
        .from(schema.scans)
        .where(and(inArray(schema.scans.imageId, imageIds.slice(i, i + 500)), eq(schema.scans.status, "done")))
        .orderBy(desc(schema.scans.finishedAt), desc(sql`rowid`))
        .all();
      for (const r of rows) if (!out.has(r.imageId)) out.set(r.imageId, r);
    }
    return out;
  }

  /** The newest scan of each image. A cancelled one never ran, so it doesn't count unless asked for. */
  #latestByImage(imageIds: string[], opts: { cancelled?: boolean } = {}): Map<string, ScanRow> {
    const out = new Map<string, ScanRow>();
    for (let i = 0; i < imageIds.length; i += 500) {
      const rows = this.#db
        .select()
        .from(schema.scans)
        .where(and(inArray(schema.scans.imageId, imageIds.slice(i, i + 500)), opts.cancelled ? undefined : ne(schema.scans.status, "cancelled")))
        .orderBy(desc(schema.scans.queuedAt), desc(sql`rowid`))
        .all();
      for (const r of rows) if (!out.has(r.imageId)) out.set(r.imageId, r);
    }
    return out;
  }

  /** Active acceptances for an environment, as "repository\ncve" keys. */
  #activeAcceptances(envId: string): Map<string, CveAcceptanceRow> {
    const now = this.#now();
    const rows = this.#db
      .select()
      .from(schema.cveAcceptances)
      .where(and(eq(schema.cveAcceptances.environmentId, envId), isNull(schema.cveAcceptances.endedAt), sql`${schema.cveAcceptances.acceptedUntil} > ${now.getTime()}`))
      .all();
    return new Map(rows.map((r) => [`${r.repository}\n${r.cveId}`, r]));
  }

  #acceptanceFor(accepted: Map<string, CveAcceptanceRow>, repositories: string[], cveId: string): CveAcceptanceRow | null {
    for (const repo of repositories) {
      const hit = accepted.get(`${repo}\n${cveId}`);
      if (hit) return hit;
    }
    return null;
  }

  #vulnRows(scanIds: string[], severities?: VulnSeverity[]): VulnerabilityRow[] {
    if (!scanIds.length) return [];
    const out: VulnerabilityRow[] = [];
    for (let i = 0; i < scanIds.length; i += 500) {
      const where = severities
        ? and(inArray(schema.vulnerabilities.scanId, scanIds.slice(i, i + 500)), inArray(schema.vulnerabilities.severity, severities))
        : inArray(schema.vulnerabilities.scanId, scanIds.slice(i, i + 500));
      out.push(...this.#db.select().from(schema.vulnerabilities).where(where).all());
    }
    return out;
  }

  /** Counts without accepted CVEs (from the summary when nothing is accepted for this image). */
  #openCounts(scan: ScanRow, repositories: string[], accepted: Map<string, CveAcceptanceRow>): { counts: SeverityCounts5; fixable: number; accepted: number } {
    const summary = scan.summary;
    const relevant = [...accepted.values()].some((a) => repositories.includes(a.repository));
    if (!relevant && summary) {
      return { counts: summary.counts, fixable: Object.values(summary.fixable).reduce((a, b) => a + b, 0), accepted: 0 };
    }
    const counts = emptyCounts5();
    let fixable = 0;
    let acceptedCount = 0;
    for (const v of this.#vulnRows([scan.id])) {
      if (this.#acceptanceFor(accepted, repositories, v.cveId)) {
        acceptedCount += 1;
        continue;
      }
      counts[v.severity] += 1;
      if (v.fixedVersion) fixable += 1;
    }
    return { counts, fixable, accepted: acceptedCount };
  }

  async #liveImages(envId: string): Promise<{ client: DockerClient; images: Json[]; containers: Json[] }> {
    const env = this.#environments.require(envId);
    const client = this.#clients.get(env);
    try {
      const [images, containers] = await Promise.all([
        withTimeout(client.listImages({ all: false, digests: true }), DOCKER_TIMEOUT_MS),
        withTimeout(client.listContainers({ all: true }), DOCKER_TIMEOUT_MS),
      ]);
      return { client, images, containers };
    } catch {
      throw errors.dockerUnavailable();
    }
  }

  async list(envId: string): Promise<VulnerabilitiesResponse> {
    const { images, containers } = await this.#liveImages(envId);
    const usage = new Map<string, { total: number; running: number }>();
    for (const c of containers) {
      const id = str(c.ImageID);
      if (!id) continue;
      const u = usage.get(id) ?? { total: 0, running: 0 };
      u.total += 1;
      if (str(c.State) === "running") u.running += 1;
      usage.set(id, u);
    }
    const ids = images.map((i) => str(i.Id)).filter(Boolean);
    const latest = this.#latestByImage(ids);
    const latestDone = this.#latestDoneByImage(ids);
    const accepted = this.#activeAcceptances(envId);
    const dbAt = this.#db_.meta?.updatedAt?.getTime() ?? null;

    const rows: ImageVulnRow[] = images.map((img) => {
      const id = str(img.Id);
      const tags = strs(img.RepoTags).filter((t) => !t.startsWith("<none>"));
      const repositories = imageRepositories([...tags, ...strs(img.RepoDigests)]);
      const last = latest.get(id);
      const done = latestDone.get(id);
      const open = done ? this.#openCounts(done, repositories, accepted) : null;
      const worst = open ? (VULN_SEVERITIES.find((s) => open.counts[s] > 0) ?? null) : null;
      return {
        id,
        tags,
        repositories,
        containers: usage.get(id)?.total ?? 0,
        runningContainers: usage.get(id)?.running ?? 0,
        status: last ? last.status : "not_scanned",
        counts: open?.counts ?? null,
        fixable: open?.fixable ?? null,
        accepted: open?.accepted ?? 0,
        secrets: done?.summary?.secrets ?? null,
        worst: done?.summary?.secrets ? "critical" : worst,
        lastScanAt: iso(done?.finishedAt ?? null),
        error: last?.status === "failed" ? last.error : null,
        stale: Boolean(done && dbAt && (!done.dbUpdatedAt || done.dbUpdatedAt.getTime() < dbAt)),
      };
    });
    return { images: rows, critical: this.#critical(envId, rows), initial: this.initialProgress(envId), unavailable: this.unavailable() };
  }

  #critical(envId: string, rows: ImageVulnRow[]): CriticalCveSummary {
    const inUse = rows.filter((r) => r.containers > 0);
    const latestDone = this.#latestDoneByImage(inUse.map((r) => r.id));
    const accepted = this.#activeAcceptances(envId);
    const cves = new Set<string>();
    let images = 0;
    for (const r of inUse) {
      const scan = latestDone.get(r.id);
      if (!scan?.summary?.counts.critical) continue;
      let hit = false;
      for (const v of this.#vulnRows([scan.id], ["critical"])) {
        if (this.#acceptanceFor(accepted, r.repositories, v.cveId)) continue;
        cves.add(v.cveId);
        hit = true;
      }
      if (hit) images += 1;
    }
    return { count: cves.size, images };
  }

  /** Critical CVE count for the overview and the sidebar badge. */
  async summary(envId: string): Promise<{ critical: CriticalCveSummary; unscannedInUse: number; initial: InitialScanProgress | null }> {
    const list = await this.list(envId);
    return {
      critical: list.critical,
      unscannedInUse: list.images.filter((i) => i.containers > 0 && i.status === "not_scanned").length,
      initial: list.initial,
    };
  }

  /**
   * Critical CVEs (not accepted) in in-use images now that this environment
   * first saw at or after `since`: "new critical CVEs" on the overview. Uses
   * cve_first_seen rather than scan history, which is pruned.
   */
  async newCriticalCves(envId: string, since: Date): Promise<NewCriticalCve[]> {
    const list = await this.list(envId);
    const inUse = list.images.filter((r) => r.containers > 0);
    const latestDone = this.#latestDoneByImage(inUse.map((r) => r.id));
    // Images scanned by another environment are first seen here now.
    this.#markSeen(this.#db, envId, [...latestDone.values()].map((s) => s.id), this.#now());
    const accepted = this.#activeAcceptances(envId);
    const now = new Map<string, NewCriticalCve>();
    for (const r of inUse) {
      const scan = latestDone.get(r.id);
      if (!scan?.summary?.counts.critical) continue;
      for (const v of this.#vulnRows([scan.id], ["critical"])) {
        if (this.#acceptanceFor(accepted, r.repositories, v.cveId)) continue;
        const item = now.get(v.cveId) ?? { cveId: v.cveId, images: [], fixable: false };
        if (!item.images.some((i) => i.id === r.id)) item.images.push({ id: r.id, name: r.tags[0] ?? r.id.slice(7, 19) });
        item.fixable ||= Boolean(v.fixedVersion);
        now.set(v.cveId, item);
      }
    }
    if (!now.size) return [];
    const ids = [...now.keys()];
    const fresh = new Set<string>();
    for (let i = 0; i < ids.length; i += 500) {
      const rows = this.#db
        .select({ cveId: schema.cveFirstSeen.cveId })
        .from(schema.cveFirstSeen)
        .where(
          and(
            eq(schema.cveFirstSeen.environmentId, envId),
            inArray(schema.cveFirstSeen.cveId, ids.slice(i, i + 500)),
            gte(schema.cveFirstSeen.firstSeenAt, since),
          ),
        )
        .all();
      for (const r of rows) fresh.add(r.cveId);
    }
    return [...now.values()].filter((c) => fresh.has(c.cveId)).sort((a, b) => a.cveId.localeCompare(b.cveId));
  }

  /** Record the CVE ids of these scans as seen by the environment (first sighting wins). */
  #markSeen(db: Pick<Db, "run">, envId: string, scanIds: string[], at: Date): void {
    for (let i = 0; i < scanIds.length; i += 500) {
      const chunk = scanIds.slice(i, i + 500);
      db.run(sql`INSERT OR IGNORE INTO cve_first_seen (environment_id, cve_id, first_seen_at)
        SELECT DISTINCT ${envId}, cve_id, ${at.getTime()} FROM vulnerabilities WHERE scan_id IN ${chunk}`);
    }
  }

  #view(row: ScanRow, names: Map<string, string>): ScanView {
    return {
      id: row.id,
      imageId: row.imageId,
      imageRef: row.imageRef,
      status: row.status,
      trigger: row.trigger,
      requestedBy: row.requestedBy ? { id: row.requestedBy, name: names.get(row.requestedBy) ?? "Deleted user" } : null,
      queuedAt: row.queuedAt.toISOString(),
      startedAt: iso(row.startedAt),
      finishedAt: iso(row.finishedAt),
      error: row.error,
      scannerVersion: row.scannerVersion,
      dbUpdatedAt: iso(row.dbUpdatedAt),
      summary: row.summary ?? null,
    };
  }

  #names(ids: (string | null | undefined)[]): Map<string, string> {
    const want = [...new Set(ids.filter((i): i is string => Boolean(i)))];
    if (!want.length) return new Map();
    return new Map(this.#db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, want)).all().map((u) => [u.id, u.name]));
  }

  scanView(row: ScanRow): ScanView {
    return this.#view(row, this.#names([row.requestedBy]));
  }

  async #liveImage(envId: string, imageId: string): Promise<{ tags: string[]; repositories: string[]; containers: { id: string; name: string; state: string }[] }> {
    const env = this.#environments.require(envId);
    const client = this.#clients.get(env);
    let inspect: Json;
    try {
      inspect = await withTimeout(client.getImage(imageId).inspect());
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) throw errors.notFound("Image not found");
      throw errors.dockerUnavailable();
    }
    const containers = await withTimeout(client.listContainers({ all: true })).catch(() => [] as Json[]);
    const tags = strs(inspect.RepoTags).filter((t) => !t.startsWith("<none>"));
    return {
      tags,
      repositories: imageRepositories([...tags, ...strs(inspect.RepoDigests)]),
      containers: containers
        .filter((c) => str(c.ImageID) === imageId)
        .map((c) => ({ id: str(c.Id), name: str(strs(c.Names)[0]).replace(/^\//, ""), state: str(c.State) })),
    };
  }

  async image(envId: string, imageId: string): Promise<ImageScanDetail> {
    const live = await this.#liveImage(envId, imageId);
    const history = this.#db.select().from(schema.scans).where(eq(schema.scans.imageId, imageId)).orderBy(desc(schema.scans.queuedAt), desc(sql`rowid`)).limit(30).all();
    const names = this.#names(history.map((h) => h.requestedBy));
    const active = history.find((h) => h.status === "queued" || h.status === "scanning") ?? null;
    const latest = history.find((h) => h.status === "done") ?? null;
    const open = latest ? this.#openCounts(latest, live.repositories, this.#activeAcceptances(envId)) : null;
    return {
      id: imageId,
      ...live,
      status: history.find((h) => h.status !== "cancelled")?.status ?? "not_scanned",
      latest: latest ? this.#view(latest, names) : null,
      active: active ? this.#view(active, names) : null,
      history: history.map((h) => this.#view(h, names)),
      counts: open?.counts ?? null,
      accepted: open?.accepted ?? 0,
    };
  }

  #acceptanceView(row: CveAcceptanceRow, names: Map<string, string>): VulnAcceptance {
    const actor = (id: string | null) => (id ? { id, name: names.get(id) ?? "Deleted user" } : null);
    return {
      id: row.id,
      repository: row.repository,
      cveId: row.cveId,
      reason: row.reason,
      acceptedBy: actor(row.acceptedBy),
      acceptedAt: row.acceptedAt.toISOString(),
      acceptedUntil: row.acceptedUntil.toISOString(),
      endedAt: iso(row.endedAt),
      endedBy: actor(row.endedBy),
      endReason: row.endReason ?? null,
    };
  }

  async vulnerabilities(envId: string, imageId: string, query: VulnQuery): Promise<{ scan: ScanView | null; repositories: string[]; vulnerabilities: VulnerabilityView[] }> {
    const live = await this.#liveImage(envId, imageId);
    const latest = this.#latestDoneByImage([imageId]).get(imageId);
    if (!latest) return { scan: null, repositories: live.repositories, vulnerabilities: [] };
    const repositories = [...new Set([...live.repositories, ...latest.repositories])];
    const accepted = this.#activeAcceptances(envId);
    const names = this.#names([...accepted.values()].flatMap((a) => [a.acceptedBy, a.endedBy]));
    const pkg = query.pkg?.toLowerCase();
    const list = this.#vulnRows([latest.id])
      .map((v): VulnerabilityView => {
        const a = this.#acceptanceFor(accepted, repositories, v.cveId);
        return {
          id: v.id,
          cveId: v.cveId,
          severity: v.severity,
          pkgName: v.pkgName,
          pkgPath: v.pkgPath,
          target: v.target,
          installedVersion: v.installedVersion,
          fixedVersion: v.fixedVersion,
          title: v.title,
          advisoryUrl: advisoryUrl(v.cveId),
          acceptance: a ? this.#acceptanceView(a, names) : null,
        };
      })
      .filter(
        (v) =>
          (!query.severity || query.severity.includes(v.severity)) &&
          (query.fixable === undefined || (query.fixable === "true") === (v.fixedVersion !== null)) &&
          (query.accepted === undefined || (query.accepted === "true") === (v.acceptance !== null)) &&
          (!pkg || v.pkgName.toLowerCase().includes(pkg)),
      )
      .sort((a, b) => sevRank(a.severity) - sevRank(b.severity) || b.cveId.localeCompare(a.cveId) || a.pkgName.localeCompare(b.pkgName));
    return { scan: this.scanView(latest), repositories, vulnerabilities: list };
  }

  async secrets(envId: string, imageId: string): Promise<ImageSecretView[]> {
    await this.#liveImage(envId, imageId);
    const latest = this.#latestDoneByImage([imageId]).get(imageId);
    if (!latest) return [];
    return this.#db
      .select()
      .from(schema.imageSecrets)
      .where(eq(schema.imageSecrets.scanId, latest.id))
      .all()
      .map((s) => ({ id: s.id, path: s.path, layer: s.layerDiffId, ruleId: s.ruleId, category: s.category, title: s.title, severity: s.severity }))
      .sort((a, b) => sevRank(a.severity) - sevRank(b.severity) || a.path.localeCompare(b.path));
  }

  /** Images on this host whose latest scan has this vulnerability (⌘K). */
  async cveHits(envId: string, cveId: string): Promise<CveImageHit[]> {
    const { images } = await this.#liveImages(envId);
    const byId = new Map(images.map((i) => [str(i.Id), i]));
    const latest = this.#latestDoneByImage([...byId.keys()]);
    const scanIds = [...latest.values()].map((s) => s.id);
    if (!scanIds.length) return [];
    const accepted = this.#activeAcceptances(envId);
    const rows = this.#db
      .select()
      .from(schema.vulnerabilities)
      .where(and(eq(schema.vulnerabilities.cveId, cveId), inArray(schema.vulnerabilities.scanId, scanIds)))
      .all();
    const scanImage = new Map([...latest.values()].map((s) => [s.id, s.imageId]));
    const hits = new Map<string, CveImageHit>();
    for (const r of rows) {
      const imageId = scanImage.get(r.scanId);
      if (!imageId || hits.has(imageId)) continue;
      const img = byId.get(imageId);
      const tags = strs(img?.RepoTags).filter((t) => !t.startsWith("<none>"));
      const repos = imageRepositories([...tags, ...strs(img?.RepoDigests)]);
      hits.set(imageId, { imageId, tags, severity: r.severity, pkgName: r.pkgName, accepted: this.#acceptanceFor(accepted, repos, cveId) !== null });
    }
    return [...hits.values()];
  }

  // ---------------------------------------------------------------- acceptances

  acceptances(envId: string): VulnAcceptance[] {
    this.#environments.require(envId);
    const rows = this.#db
      .select()
      .from(schema.cveAcceptances)
      .where(eq(schema.cveAcceptances.environmentId, envId))
      .orderBy(desc(schema.cveAcceptances.acceptedAt))
      .limit(500)
      .all();
    const names = this.#names(rows.flatMap((r) => [r.acceptedBy, r.endedBy]));
    return rows.map((r) => this.#acceptanceView(r, names));
  }

  /**
   * Accept a CVE for an image repository in this environment (it then covers
   * every tag and digest of that repository). Only for a CVE that a scanned
   * image of that repository on this host actually has. Extending ends the
   * previous acceptance and records a new one.
   */
  async accept(envId: string, input: AcceptVulnInput, actor: ScanActor): Promise<{ acceptance: VulnAcceptance; previous: VulnAcceptance | null }> {
    const { images } = await this.#liveImages(envId);
    const candidates = images.filter((i) => imageRepositories([...strs(i.RepoTags), ...strs(i.RepoDigests)]).includes(input.repository)).map((i) => str(i.Id));
    const scans = [...this.#latestDoneByImage(candidates).values()].map((s) => s.id);
    const evidence = scans.length
      ? this.#db
          .select({ id: schema.vulnerabilities.id })
          .from(schema.vulnerabilities)
          .where(and(eq(schema.vulnerabilities.cveId, input.cveId), inArray(schema.vulnerabilities.scanId, scans)))
          .get()
      : undefined;
    if (!evidence) throw errors.notFound(`No scanned image of ${input.repository} on this host has ${input.cveId}`);

    const now = this.#now();
    const until = new Date(now.getTime() + input.days * 86_400_000);
    const current = this.#activeAcceptances(envId).get(`${input.repository}\n${input.cveId}`) ?? null;
    const row: CveAcceptanceRow = {
      id: randomUUID(),
      environmentId: envId,
      repository: input.repository,
      cveId: input.cveId,
      reason: input.reason,
      acceptedBy: actor.id,
      acceptedAt: now,
      acceptedUntil: until,
      endedAt: null,
      endedBy: null,
      endReason: null,
    };
    this.#db.transaction(
      (tx) => {
        if (current) {
          tx.update(schema.cveAcceptances).set({ endedAt: now, endedBy: actor.id, endReason: "extended" }).where(eq(schema.cveAcceptances.id, current.id)).run();
        }
        tx.insert(schema.cveAcceptances).values(row).run();
      },
      { behavior: "immediate" },
    );
    this.onFindingsChanged([envId]);
    const names = this.#names([actor.id, current?.acceptedBy]);
    return { acceptance: this.#acceptanceView(row, names), previous: current ? this.#acceptanceView({ ...current, endedAt: now, endedBy: actor.id, endReason: "extended" }, names) : null };
  }

  revoke(envId: string, acceptanceId: string, actor: ScanActor): VulnAcceptance {
    const row = this.#db
      .select()
      .from(schema.cveAcceptances)
      .where(and(eq(schema.cveAcceptances.id, acceptanceId), eq(schema.cveAcceptances.environmentId, envId)))
      .get();
    if (!row) throw errors.notFound("Acceptance not found");
    if (row.endedAt || row.acceptedUntil.getTime() <= this.#now().getTime()) throw errors.conflict("This acceptance is no longer active");
    const now = this.#now();
    this.#db.update(schema.cveAcceptances).set({ endedAt: now, endedBy: actor.id, endReason: "revoked" }).where(eq(schema.cveAcceptances.id, row.id)).run();
    this.onFindingsChanged([envId]);
    return this.#acceptanceView({ ...row, endedAt: now, endedBy: actor.id, endReason: "revoked" }, this.#names([row.acceptedBy, actor.id]));
  }

  // ---------------------------------------------------------------- posture

  /**
   * Facts for the image rules (RP-I…), per image id, from each image's latest
   * finished scan with accepted CVEs left out. Unscanned images get no facts.
   */
  imageFacts(envId: string, images: { imageId: string; repositories: string[] }[], opts: { markSeen?: boolean } = {}): Map<string, ImageScanFacts> {
    const out = new Map<string, ImageScanFacts>();
    const ids = [...new Set(images.map((i) => i.imageId).filter(Boolean))];
    const latest = this.#latestDoneByImage(ids);
    if (!latest.size) return out;
    const accepted = this.#activeAcceptances(envId);
    const repos = new Map<string, Set<string>>();
    for (const i of images) {
      const set = repos.get(i.imageId) ?? new Set<string>();
      for (const r of i.repositories) set.add(r);
      repos.set(i.imageId, set);
    }
    const scanIds = [...latest.values()].map((s) => s.id);
    // Evaluating is when an environment starts running an image scanned elsewhere (a pre-deploy check isn't).
    if (opts.markSeen !== false) this.#markSeen(this.#db, envId, scanIds, this.#now());
    const vulns = this.#vulnRows(scanIds, ["critical", "high"]);
    const secrets = scanIds.length ? this.#db.select().from(schema.imageSecrets).where(inArray(schema.imageSecrets.scanId, scanIds)).all() : [];
    for (const [imageId, scan] of latest) {
      const repositories = [...new Set([...(repos.get(imageId) ?? []), ...scan.repositories])];
      const facts: ImageScanFacts = { criticalFixable: [], criticalUnfixed: [], highFixable: [], secrets: [] };
      const seen = new Set<string>();
      for (const v of vulns) {
        if (v.scanId !== scan.id || this.#acceptanceFor(accepted, repositories, v.cveId)) continue;
        const bucket = v.severity === "critical" ? (v.fixedVersion ? "criticalFixable" : "criticalUnfixed") : v.fixedVersion ? "highFixable" : null;
        if (!bucket || seen.has(`${bucket}\n${v.cveId}`)) continue;
        seen.add(`${bucket}\n${v.cveId}`);
        facts[bucket].push(v.cveId);
      }
      for (const s of secrets) if (s.scanId === scan.id) facts.secrets.push({ path: s.path, title: s.title, ruleId: s.ruleId });
      for (const k of ["criticalFixable", "criticalUnfixed", "highFixable"] as const) facts[k].sort();
      out.set(imageId, facts);
    }
    return out;
  }
}

/** A scan failure with a message meant for the user. */
class ScanFailure extends Error {}
/** Reading the image from Docker broke off: on an agent's host, maybe because the agent's connection did. */
class DockerFailure extends ScanFailure {}

/** The images containers use, each with what one of them calls it (null: only its id). */
function imagesInUse(containers: Json[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const c of containers) {
    const id = str(c.ImageID);
    const name = str(c.Image);
    if (id && !out.get(id)) out.set(id, /^(sha256:)?[a-f0-9]{12,64}$/.test(name) ? null : name || null);
  }
  return out;
}

function tooLargeForAgent(bytes: number, cap: number): string {
  const mib = (n: number) => Math.ceil(n / 1024 ** 2);
  return `The image is too large to export over the agent's tunnel (about ${mib(bytes)} MiB, the cap is ${mib(cap)} MiB): raise SCAN_AGENT_MAX_MB to scan it`;
}
