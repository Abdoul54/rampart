import type { PrunePreview, PruneResult, VolumeDetail, VolumeSizes, VolumeSummary } from "@rampart/shared";
import { callDocker, dockerMessage } from "../../lib/docker-call.ts";
import { errors } from "../../lib/errors.ts";
import { redactLabel, redactOption } from "../containers/redact.ts";
import { type ResourceUsage, resourceUsage, type VolumeUser } from "../containers/usage.ts";
import { DOCKER_ACTION_TIMEOUT_MS, type DockerClient, type DockerClients } from "../environments/docker.ts";
import type { EnvironmentService } from "../environments/service.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");

const NOT_FOUND = "Volume not found";
export const ANONYMOUS_LABEL = "com.docker.volume.anonymous";
/** `docker system df -v` walks every volume: bounded, and cached briefly. */
export const SIZES_TIMEOUT_MS = 20_000;
export const SIZES_TTL_MS = 60_000;

/** Docker labels anonymous volumes since API 1.42; older ones are recognisable by their 64-hex names. */
export function isAnonymousVolume(name: string, labels: Json): boolean {
  return ANONYMOUS_LABEL in labels || /^[a-f0-9]{64}$/.test(name);
}

function created(v: unknown): string | null {
  const s = str(v);
  return !s || s.startsWith("0001-01-01") ? null : s;
}

export function toVolumeSummary(raw: Json, users: VolumeUser[], isSelf: boolean): VolumeSummary {
  const name = str(raw.Name);
  const labels = obj(raw.Labels);
  return {
    name,
    driver: str(raw.Driver) || "local",
    scope: str(raw.Scope) || "local",
    created: created(raw.CreatedAt),
    anonymous: isAnonymousVolume(name, labels),
    project: str(labels["com.docker.compose.project"]) || null,
    containers: users.length,
    isSelf,
  };
}

/**
 * Volumes, live from Docker. Prune removes exactly the unused volumes it
 * previews, one by one (never Docker's prune: on engines before API 1.42 it
 * also deletes named volumes). Rampart's own volumes are never removed.
 */
export class VolumeService {
  readonly #environments: EnvironmentService;
  readonly #clients: DockerClients;
  readonly #selfId: string | null;
  readonly #now: () => number;
  readonly #sizes = new Map<string, { at: number; value?: VolumeSizes; pending?: Promise<VolumeSizes> }>();

  constructor(deps: { environments: EnvironmentService; clients: DockerClients; selfContainerId: string | null; now?: () => number }) {
    this.#environments = deps.environments;
    this.#clients = deps.clients;
    this.#selfId = deps.selfContainerId;
    this.#now = deps.now ?? Date.now;
  }

  #client(envId: string): DockerClient {
    return this.#clients.get(this.#environments.require(envId));
  }

  async #state(client: DockerClient): Promise<{ volumes: Json[]; usage: ResourceUsage }> {
    const [list, containers] = await Promise.all([
      callDocker(() => client.listVolumes()),
      callDocker(() => client.listContainers({ all: true })),
    ]);
    return { volumes: arr(list.Volumes).map(obj), usage: resourceUsage(containers, this.#selfId) };
  }

  #summaries({ volumes, usage }: { volumes: Json[]; usage: ResourceUsage }): VolumeSummary[] {
    return volumes
      .map((v) => {
        const name = str(v.Name);
        return toVolumeSummary(v, usage.volumes.get(name) ?? [], usage.self.volumes.has(name));
      })
      .sort((a, b) => Number(a.anonymous) - Number(b.anonymous) || a.name.localeCompare(b.name));
  }

  async list(envId: string): Promise<VolumeSummary[]> {
    return this.#summaries(await this.#state(this.#client(envId)));
  }

  /** Sizes from `docker system df`, cached per environment for a minute. */
  async sizes(envId: string, opts: { cachedOnly?: boolean } = {}): Promise<VolumeSizes | null> {
    const client = this.#client(envId);
    const cached = this.#sizes.get(envId);
    if (cached?.value && this.#now() - cached.at < SIZES_TTL_MS) return cached.value;
    if (opts.cachedOnly) return null;
    if (cached?.pending) return cached.pending;
    const pending = callDocker(() => client.df(), { ms: SIZES_TIMEOUT_MS }).then((df): VolumeSizes => {
      const sizes: Record<string, number | null> = {};
      for (const v of arr(df.Volumes).map(obj)) {
        const size = obj(v.UsageData).Size;
        sizes[str(v.Name)] = typeof size === "number" && size >= 0 ? size : null;
      }
      return { sizes, computedAt: new Date(this.#now()).toISOString() };
    });
    this.#sizes.set(envId, { at: 0, pending });
    try {
      const value = await pending;
      this.#sizes.set(envId, { at: this.#now(), value });
      return value;
    } catch (error) {
      this.#sizes.delete(envId);
      throw error;
    }
  }

  async detail(envId: string, name: string, opts: { showMountpoint: boolean }): Promise<VolumeDetail> {
    const client = this.#client(envId);
    const [raw, containers] = await Promise.all([
      callDocker(() => client.getVolume(name).inspect(), { notFound: NOT_FOUND }),
      callDocker(() => client.listContainers({ all: true })),
    ]);
    const usage = resourceUsage(containers, this.#selfId);
    const users = usage.volumes.get(name) ?? [];
    return {
      ...toVolumeSummary(raw, users, usage.self.volumes.has(name)),
      mountpoint: opts.showMountpoint ? str(raw.Mountpoint) || null : null,
      options: Object.entries(obj(raw.Options)).map(([k, v]) => redactOption(k, str(v))),
      labels: Object.entries(obj(raw.Labels))
        .map(([k, v]) => redactLabel(k, str(v)))
        .sort((a, b) => a.key.localeCompare(b.key)),
      usedBy: users,
    };
  }

  /** Look up for the audit row before acting. */
  async prepare(envId: string, name: string): Promise<VolumeSummary> {
    const client = this.#client(envId);
    const [raw, containers] = await Promise.all([
      callDocker(() => client.getVolume(name).inspect(), { notFound: NOT_FOUND }),
      callDocker(() => client.listContainers({ all: true })),
    ]);
    const usage = resourceUsage(containers, this.#selfId);
    return toVolumeSummary(raw, usage.volumes.get(name) ?? [], usage.self.volumes.has(name));
  }

  async remove(envId: string, volume: VolumeSummary, confirmName: string): Promise<void> {
    if (confirmName !== volume.name) throw errors.badRequest("Type the volume name exactly to confirm");
    if (volume.isSelf) throw errors.conflict("Rampart itself uses this volume; it can't be removed from here");
    if (volume.containers > 0) {
      throw errors.conflict(`In use by ${volume.containers} container${volume.containers === 1 ? "" : "s"}. Remove them first.`);
    }
    this.#environments.requireWritable(envId);
    const client = this.#client(envId);
    await callDocker(() => client.getVolume(volume.name).remove(), { ms: DOCKER_ACTION_TIMEOUT_MS, notFound: NOT_FOUND });
    this.#sizes.delete(envId);
  }

  #candidates(state: { volumes: Json[]; usage: ResourceUsage }, includeNamed: boolean): VolumeSummary[] {
    return this.#summaries(state).filter((v) => v.containers === 0 && !v.isSelf && (includeNamed || v.anonymous));
  }

  async prunePreview(envId: string, includeNamed: boolean): Promise<PrunePreview> {
    const items = this.#candidates(await this.#state(this.#client(envId)), includeNamed);
    // Sizes only if they're quick to get; the preview mustn't hang on df.
    const sizes = await this.sizes(envId).catch(() => null);
    const sized = items.map((v) => ({ id: v.name, name: v.name, size: sizes?.sizes[v.name] ?? null }));
    return {
      items: sized,
      totalBytes: sized.every((i) => i.size !== null) ? sized.reduce((sum, i) => sum + (i.size ?? 0), 0) : null,
    };
  }

  /** Removes the unused volumes, one by one; anything now in use is skipped, not forced. */
  async prune(envId: string, includeNamed: boolean, confirmName: string): Promise<PruneResult> {
    const env = this.#environments.requireWritable(envId);
    if (confirmName !== env.name) throw errors.badRequest("Type the environment name exactly to confirm");
    const client = this.#client(envId);
    const candidates = this.#candidates(await this.#state(client), includeNamed);
    const sizes = await this.sizes(envId, { cachedOnly: true }).catch(() => null);
    const result: PruneResult = { deleted: [], spaceReclaimed: 0, skipped: [] };
    for (const v of candidates) {
      try {
        await callDocker(() => client.getVolume(v.name).remove(), { ms: DOCKER_ACTION_TIMEOUT_MS, notFound: NOT_FOUND });
        result.deleted.push(v.name);
        const size = sizes?.sizes[v.name];
        result.spaceReclaimed = size == null || result.spaceReclaimed === null ? null : result.spaceReclaimed + size;
      } catch (error) {
        result.skipped.push({ name: v.name, reason: dockerMessage(error) });
      }
    }
    this.#sizes.delete(envId);
    return result;
  }
}
