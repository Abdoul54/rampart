import type { ContainerStats, ContainerStatsLite } from "@bulkhead/shared";
import { type DockerClient, withTimeout } from "../environments/docker.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Run `fn` over `items` with at most `limit` in flight. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: "fulfilled", value: await fn(items[index] as T) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export interface CpuSample {
  total: number;
  system: number;
  cpus: number;
}

export function cpuSample(cpuStats: unknown): CpuSample {
  const s = obj(cpuStats);
  const usage = obj(s.cpu_usage);
  const perCpu = Array.isArray(usage.percpu_usage) ? usage.percpu_usage.length : 0;
  return { total: num(usage.total_usage), system: num(s.system_cpu_usage), cpus: num(s.online_cpus) || perCpu || 1 };
}

/** Docker's formula: (container CPU delta / system CPU delta) * CPUs * 100. */
export function cpuPercent(prev: CpuSample, cur: CpuSample): number | null {
  const cpuDelta = cur.total - prev.total;
  const systemDelta = cur.system - prev.system;
  if (systemDelta <= 0 || cpuDelta < 0) return null;
  return Math.round((cpuDelta / systemDelta) * cur.cpus * 10_000) / 100;
}

/** Memory in use, excluding reclaimable page cache (as `docker stats` does). */
export function memoryUsage(raw: Json): { memoryUsed: number; memoryLimit: number } {
  const mem = obj(raw.memory_stats);
  const stats = obj(mem.stats);
  const cache = num(stats.inactive_file) || num(stats.total_inactive_file) || num(stats.cache);
  return { memoryUsed: Math.max(num(mem.usage) - cache, 0), memoryLimit: num(mem.limit) };
}

/** Full snapshot from a non-one-shot stats call (it includes precpu_stats). */
export function toContainerStats(raw: Json, now: Date): ContainerStats {
  let networkRx = 0;
  let networkTx = 0;
  for (const net of Object.values(obj(raw.networks))) {
    networkRx += num(obj(net).rx_bytes);
    networkTx += num(obj(net).tx_bytes);
  }
  let blockRead = 0;
  let blockWrite = 0;
  const io = obj(raw.blkio_stats).io_service_bytes_recursive;
  for (const entry of Array.isArray(io) ? io : []) {
    const op = String(obj(entry).op).toLowerCase();
    if (op === "read") blockRead += num(obj(entry).value);
    if (op === "write") blockWrite += num(obj(entry).value);
  }
  return {
    cpuPercent: cpuPercent(cpuSample(raw.precpu_stats), cpuSample(raw.cpu_stats)),
    ...memoryUsage(raw),
    networkRx,
    networkTx,
    blockRead,
    blockWrite,
    pids: num(obj(raw.pids_stats).current),
    sampledAt: now.toISOString(),
  };
}

export interface StatsSample {
  sampledAt: string;
  stats: Record<string, ContainerStatsLite>;
}

/**
 * Lightweight stats for the container list. One-shot stats calls return in
 * ~10 ms but carry no CPU baseline, so CPU % is computed against the previous
 * sample of the same container (null on the first one).
 *
 * One shared sample per environment: every request inside `windowMs` (and
 * every concurrent request) reuses it, so many viewers don't multiply Docker
 * calls. At most `concurrency` stats calls run at once.
 */
export class StatsSampler {
  readonly #windowMs: number;
  readonly #concurrency: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, { takenAt: number; result: Promise<StatsSample> }>();
  readonly #previous = new Map<string, Map<string, CpuSample>>();

  constructor(opts: { windowMs?: number; concurrency?: number; now?: () => number } = {}) {
    this.#windowMs = opts.windowMs ?? 10_000;
    this.#concurrency = opts.concurrency ?? 8;
    this.#now = opts.now ?? Date.now;
  }

  sample(envId: string, client: DockerClient): Promise<StatsSample> {
    const now = this.#now();
    const cached = this.#cache.get(envId);
    if (cached && now - cached.takenAt < this.#windowMs) return cached.result;

    const result = this.#take(envId, client, now);
    this.#cache.set(envId, { takenAt: now, result });
    // Never cache a failure: the next request retries.
    result.catch(() => {
      if (this.#cache.get(envId)?.result === result) this.#cache.delete(envId);
    });
    return result;
  }

  forget(envId: string): void {
    this.#cache.delete(envId);
    this.#previous.delete(envId);
  }

  async #take(envId: string, client: DockerClient, now: number): Promise<StatsSample> {
    const running = await withTimeout(client.listContainers({ all: false }));
    const ids = running.map((c) => String(c.Id));
    const previous = this.#previous.get(envId) ?? new Map<string, CpuSample>();
    const next = new Map<string, CpuSample>();
    const stats: Record<string, ContainerStatsLite> = {};

    const results = await mapLimit(ids, this.#concurrency, async (id) => ({
      id,
      raw: await withTimeout(client.getContainer(id).stats({ stream: false, "one-shot": true })),
    }));
    for (const result of results) {
      if (result.status !== "fulfilled") continue; // container stopped mid-sample, etc.
      const { id, raw } = result.value;
      const sample = cpuSample(raw.cpu_stats);
      const prev = previous.get(id);
      stats[id] = { cpuPercent: prev ? cpuPercent(prev, sample) : null, ...memoryUsage(raw) };
      next.set(id, sample);
    }
    this.#previous.set(envId, next);
    return { sampledAt: new Date(now).toISOString(), stats };
  }
}
