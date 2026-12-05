import { and, type Db, eq, schema } from "@rampart/db";
import type { HealthSnapshot, HostInfo } from "@rampart/shared";
import {
  classifyDockerError,
  type DockerClient,
  type DockerClients,
  NotDockerError,
  withTimeout,
} from "./docker.ts";

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown) => (typeof v === "string" ? v.slice(0, 200) : "");

/**
 * Whitelist of host facts. Raw `docker info` also carries proxy URLs (which
 * can embed credentials), registry config, labels and paths: never pass it on.
 */
export function toHostInfo(version: Record<string, unknown>, info: Record<string, unknown>): HostInfo {
  const running = num(info.ContainersRunning);
  const paused = num(info.ContainersPaused);
  const stopped = num(info.ContainersStopped);
  return {
    dockerVersion: str(version.Version) || str(info.ServerVersion),
    apiVersion: str(version.ApiVersion),
    os: str(info.OperatingSystem),
    osType: str(info.OSType) || str(version.Os),
    kernel: str(info.KernelVersion) || str(version.KernelVersion),
    architecture: str(info.Architecture) || str(version.Arch),
    cpus: num(info.NCPU),
    memoryBytes: num(info.MemTotal),
    containers: { total: num(info.Containers) || running + paused + stopped, running, paused, stopped },
    images: num(info.Images),
  };
}

/** ping + version + info, each bounded by a timeout. Never throws. */
export async function probeDocker(client: DockerClient, now: () => Date = () => new Date()): Promise<HealthSnapshot> {
  const started = performance.now();
  try {
    const pong = await withTimeout(client.ping());
    if (String(pong).trim() !== "OK") throw new NotDockerError();
    const latencyMs = Math.round(performance.now() - started);
    const [version, info] = await Promise.all([withTimeout(client.version()), withTimeout(client.info())]);
    return {
      status: "online",
      checkedAt: now().toISOString(),
      latencyMs,
      host: toHostInfo(version, info),
      error: null,
    };
  } catch (error) {
    return {
      status: "offline",
      checkedAt: now().toISOString(),
      latencyMs: null,
      host: null,
      error: classifyDockerError(error),
    };
  }
}

type EnvRef = { id: string; name: string; endpoint: string };

/**
 * Keeps each environment's latest health snapshot in memory (host details are
 * never written to the DB) and its status/lastSeenAt in the DB. Checks every
 * `intervalMs`; at most one check per environment runs at a time.
 */
export class HealthMonitor {
  readonly #db: Db;
  readonly #clients: DockerClients;
  readonly #intervalMs: number;
  readonly #now: () => Date;
  readonly #log: (message: string) => void;
  readonly #snapshots = new Map<string, { endpoint: string; snapshot: HealthSnapshot }>();
  readonly #inFlight = new Map<string, Promise<HealthSnapshot>>();
  #timer: NodeJS.Timeout | undefined;
  /** Every recorded check (notifications watch for offline/online). */
  onChecked: (env: EnvRef, snapshot: HealthSnapshot) => void = () => {};

  constructor(deps: {
    db: Db;
    clients: DockerClients;
    intervalMs?: number;
    now?: () => Date;
    log?: (message: string) => void;
  }) {
    this.#db = deps.db;
    this.#clients = deps.clients;
    this.#intervalMs = deps.intervalMs ?? 30_000;
    this.#now = deps.now ?? (() => new Date());
    this.#log = deps.log ?? ((m) => console.log(m));
  }

  /** Latest snapshot, if it was taken against the environment's current endpoint. */
  snapshot(env: { id: string; endpoint: string }): HealthSnapshot | null {
    const entry = this.#snapshots.get(env.id);
    return entry?.endpoint === env.endpoint ? entry.snapshot : null;
  }

  check(env: EnvRef): Promise<HealthSnapshot> {
    const key = `${env.id}\n${env.endpoint}`;
    const running = this.#inFlight.get(key);
    if (running) return running;
    const task = this.#run(env).finally(() => this.#inFlight.delete(key));
    this.#inFlight.set(key, task);
    return task;
  }

  async checkAll(): Promise<void> {
    const rows = this.#db
      .select({ id: schema.environments.id, name: schema.environments.name, endpoint: schema.environments.endpoint })
      .from(schema.environments)
      .all();
    await Promise.allSettled(rows.map((env) => this.check(env)));
  }

  start(): void {
    if (this.#timer) return;
    void this.checkAll();
    this.#timer = setInterval(() => void this.checkAll(), this.#intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  forget(envId: string): void {
    this.#snapshots.delete(envId);
    this.#clients.forget(envId);
  }

  async #run(env: EnvRef): Promise<HealthSnapshot> {
    const snapshot = await probeDocker(this.#clients.get(env), this.#now);
    const checkedAt = new Date(snapshot.checkedAt);

    // Only record the result if the environment still points at the endpoint
    // we probed (it may have been edited or deleted meanwhile).
    const previous = this.#db
      .select({ status: schema.environments.status })
      .from(schema.environments)
      .where(and(eq(schema.environments.id, env.id), eq(schema.environments.endpoint, env.endpoint)))
      .get();
    if (!previous) return snapshot;

    this.#db
      .update(schema.environments)
      .set({
        status: snapshot.status,
        ...(snapshot.status === "online" ? { lastSeenAt: checkedAt } : {}),
      })
      .where(and(eq(schema.environments.id, env.id), eq(schema.environments.endpoint, env.endpoint)))
      .run();
    this.#snapshots.set(env.id, { endpoint: env.endpoint, snapshot });

    if (previous.status !== snapshot.status) {
      const reason = snapshot.error ? ` (${snapshot.error.code})` : "";
      this.#log(`[environments] ${JSON.stringify(env.name)} is ${snapshot.status}${reason}`);
    }
    try {
      this.onChecked(env, snapshot);
    } catch (error) {
      this.#log(`[environments] notifying failed: ${(error as Error).message}`);
    }
    return snapshot;
  }
}
