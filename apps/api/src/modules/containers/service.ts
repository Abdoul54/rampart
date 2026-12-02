import type { ContainerAction, ContainerSummary } from "@bulkhead/shared";
import { AppError, errors } from "../../lib/errors.ts";
import {
  DOCKER_ACTION_TIMEOUT_MS,
  DOCKER_TIMEOUT_MS,
  type DockerClients,
  type DockerContainer,
  withTimeout,
} from "../environments/docker.ts";
import type { EnvironmentService } from "../environments/service.ts";
import { containerIdentity, envValue, isSelfContainer, toContainerDetail, toContainerSummary } from "./schema.ts";
import type { LogLine } from "@bulkhead/shared";
import { createLogParser } from "../logs/demux.ts";
import type { StatsSampler } from "./stats.ts";
import { toContainerStats } from "./stats.ts";

type Json = Record<string, unknown>;

function dockerMessage(error: unknown): string {
  const e = error as { json?: { message?: unknown }; reason?: unknown; message?: unknown };
  const message = e?.json?.message ?? e?.reason ?? e?.message ?? "Docker error";
  return String(message).slice(0, 300);
}

/** Docker/network failure -> API error. */
export function mapDockerError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const status = (error as { statusCode?: unknown })?.statusCode;
  if (typeof status !== "number") return errors.dockerUnavailable();
  if (status === 404) return errors.notFound("Container not found");
  if (status === 409) return errors.conflict(dockerMessage(error));
  if (status === 400) return errors.badRequest(dockerMessage(error));
  return new AppError(502, "internal", `Docker refused the request: ${dockerMessage(error)}`);
}

async function docker<T>(call: () => Promise<T>, ms = DOCKER_TIMEOUT_MS): Promise<T> {
  try {
    return await withTimeout(call(), ms);
  } catch (error) {
    throw mapDockerError(error);
  }
}

/** A container that was looked up, ready to act on (and to name in the audit log). */
export interface PreparedContainer {
  envId: string;
  container: DockerContainer;
  raw: Json;
  id: string;
  name: string;
  image: string;
  isSelf: boolean;
}

/**
 * Containers, live from Docker (CLAUDE.md rule 2: nothing is stored).
 * Lifecycle actions on Bulkhead's own container need `force`.
 */
export class ContainerService {
  readonly #environments: EnvironmentService;
  readonly #clients: DockerClients;
  readonly #sampler: StatsSampler;
  readonly #selfId: string | null;
  readonly #now: () => Date;

  constructor(deps: {
    environments: EnvironmentService;
    clients: DockerClients;
    sampler: StatsSampler;
    selfContainerId: string | null;
    now?: () => Date;
  }) {
    this.#environments = deps.environments;
    this.#clients = deps.clients;
    this.#sampler = deps.sampler;
    this.#selfId = deps.selfContainerId;
    this.#now = deps.now ?? (() => new Date());
  }

  #client(envId: string) {
    return this.#clients.get(this.#environments.require(envId));
  }

  async list(envId: string): Promise<ContainerSummary[]> {
    const client = this.#client(envId);
    const raw = await docker(() => client.listContainers({ all: true }));
    return raw
      .map((c) => toContainerSummary(c, this.#selfId))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async prepare(envId: string, ref: string): Promise<PreparedContainer> {
    const container = this.#client(envId).getContainer(ref);
    const raw = await docker(() => container.inspect());
    const identity = containerIdentity(raw);
    return {
      envId,
      container,
      raw,
      id: identity.id,
      name: identity.name,
      image: identity.image,
      isSelf: isSelfContainer(identity, this.#selfId),
    };
  }

  detail(prepared: PreparedContainer) {
    return toContainerDetail(prepared.raw, this.#selfId);
  }

  #guardSelf(prepared: PreparedContainer, force: boolean | undefined) {
    if (prepared.isSelf && !force) {
      throw errors.conflict(
        "This is Bulkhead's own container. Acting on it would take this dashboard down; pass force to do it anyway.",
      );
    }
  }

  /** Returns false when Docker reports nothing to do (already started/stopped). */
  async act(prepared: PreparedContainer, action: ContainerAction, opts: { force?: boolean | undefined }) {
    if (action !== "start") this.#guardSelf(prepared, opts.force);
    const c = prepared.container;
    const run = {
      start: () => c.start(),
      stop: () => c.stop(),
      restart: () => c.restart(),
      kill: () => c.kill({ signal: "SIGKILL" }),
    }[action];
    try {
      await withTimeout(run(), DOCKER_ACTION_TIMEOUT_MS);
      return { changed: true };
    } catch (error) {
      if ((error as { statusCode?: unknown })?.statusCode === 304) return { changed: false };
      throw mapDockerError(error);
    }
  }

  async remove(
    prepared: PreparedContainer,
    opts: { confirmName: string; force?: boolean | undefined; removeVolumes?: boolean | undefined },
  ) {
    if (opts.confirmName !== prepared.name) {
      throw errors.badRequest("Type the container name exactly to confirm");
    }
    this.#guardSelf(prepared, opts.force);
    await docker(
      () => prepared.container.remove({ force: opts.force === true, v: opts.removeVolumes === true }),
      DOCKER_ACTION_TIMEOUT_MS,
    );
  }

  revealEnv(prepared: PreparedContainer, name: string): string {
    const value = envValue(prepared.raw, name);
    if (value === undefined) throw errors.notFound("No such environment variable");
    return value;
  }

  async stats(prepared: PreparedContainer) {
    // Not one-shot: Docker samples twice (~1 s) so CPU % is accurate immediately.
    const raw = await docker(() => prepared.container.stats({ stream: false }));
    return toContainerStats(raw, this.#now());
  }

  /** Logs as text (no follow), capped by lines and bytes. */
  async downloadLogs(
    prepared: PreparedContainer,
    q: { tail: number; since?: string | undefined; until?: string | undefined; timestamps: boolean; stdout: boolean; stderr: boolean },
    maxBytes = 20 * 1024 * 1024,
  ) {
    const toUnix = (v?: string) => (v ? (/^\d+$/.test(v) ? Number(v) : Math.floor(Date.parse(v) / 1000)) : undefined);
    const since = toUnix(q.since);
    const until = toUnix(q.until);
    const raw = await docker(() =>
      prepared.container.logs({
        follow: false,
        stdout: q.stdout,
        stderr: q.stderr,
        tail: q.tail,
        timestamps: q.timestamps,
        ...(since && Number.isFinite(since) ? { since } : {}),
        ...(until && Number.isFinite(until) ? { until } : {}),
      }),
    );
    const tty = (prepared.raw.Config as { Tty?: boolean } | undefined)?.Tty === true;
    const out: string[] = [];
    let bytes = 0;
    let truncated = false;
    const parser = createLogParser({ tty, timestamps: q.timestamps }, (l: LogLine) => {
      if (truncated) return;
      const text = `${l.ts ? `${l.ts} ` : ""}${l.stream} ${l.line}\n`;
      bytes += Buffer.byteLength(text);
      if (bytes > maxBytes) {
        truncated = true;
        return;
      }
      out.push(text);
    });
    parser.push(Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw)));
    parser.end();
    return { text: out.join(""), lines: out.length, truncated };
  }

  async statsList(envId: string) {
    const client = this.#client(envId);
    try {
      return await this.#sampler.sample(envId, client);
    } catch (error) {
      throw mapDockerError(error);
    }
  }
}
