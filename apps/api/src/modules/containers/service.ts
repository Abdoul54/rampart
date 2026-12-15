import type { ContainerAction, ContainerSummary } from "@rampart/shared";
import { callDocker, mapDockerError as mapDockerErrorFor } from "../../lib/docker-call.ts";
import { AppError, errors } from "../../lib/errors.ts";
import {
  DOCKER_ACTION_TIMEOUT_MS,
  DOCKER_TIMEOUT_MS,
  type DockerClients,
  type DockerContainer,
  withTimeout,
} from "../environments/docker.ts";
import type { EnvironmentService } from "../environments/service.ts";
import {
  type AgentHint,
  containerIdentity,
  envValue,
  isAgentContainer,
  isSelfContainer,
  toContainerDetail,
  toContainerSummary,
} from "./schema.ts";
import type { LogLine } from "@rampart/shared";
import { createLogParser } from "../logs/demux.ts";
import type { StatsSampler } from "./stats.ts";
import { toContainerStats } from "./stats.ts";

type Json = Record<string, unknown>;

/** Docker/network failure -> API error (404 means the container is gone). */
export function mapDockerError(error: unknown): AppError {
  return mapDockerErrorFor(error, "Container not found");
}

async function docker<T>(call: () => Promise<T>, ms = DOCKER_TIMEOUT_MS): Promise<T> {
  return callDocker(call, { ms, notFound: "Container not found" });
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
  /** The agent environment's own agent (see isAgentContainer); its environment's name when it is. */
  agentOf: string | null;
  /** How the container was told apart (for the detail view). */
  agentHint: AgentHint | null;
}

/** What an action on an agent's own container answers when the tunnel drops mid-request. */
export interface ActResult {
  changed: boolean;
  /** The agent went down with its own container: Docker carries the action out, the answer can't come back. */
  disconnected?: true;
}

/**
 * Containers, live from Docker (CLAUDE.md rule 2: nothing is stored).
 * Lifecycle actions on Rampart's own container need `force`.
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

  /** On an agent environment, which container its agent runs in (null elsewhere). */
  #agentHint(envId: string): AgentHint | null {
    const env = this.#environments.require(envId);
    if (env.type !== "agent") return null;
    return { containerId: this.#environments.agentContainer?.(envId) ?? null };
  }

  async list(envId: string): Promise<ContainerSummary[]> {
    const client = this.#client(envId);
    const raw = await docker(() => client.listContainers({ all: true }));
    const agent = this.#agentHint(envId);
    return raw
      .map((c) => toContainerSummary(c, this.#selfId, agent))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async prepare(envId: string, ref: string): Promise<PreparedContainer> {
    const container = this.#client(envId).getContainer(ref);
    const raw = await docker(() => container.inspect());
    const identity = containerIdentity(raw);
    const agentHint = this.#agentHint(envId);
    return {
      envId,
      container,
      raw,
      id: identity.id,
      name: identity.name,
      image: identity.image,
      isSelf: isSelfContainer(identity, this.#selfId),
      agentOf: isAgentContainer(identity, agentHint) ? this.#environments.require(envId).name : null,
      agentHint,
    };
  }

  detail(prepared: PreparedContainer) {
    return toContainerDetail(prepared.raw, this.#selfId, prepared.agentHint);
  }

  #guardSelf(prepared: PreparedContainer, force: boolean | undefined) {
    if (prepared.isSelf && !force) {
      throw errors.conflict(
        "This is Rampart's own container. Acting on it would take this dashboard down; pass force to do it anyway.",
      );
    }
  }

  /**
   * An agent environment's own agent: stopping it disconnects the
   * environment, and only someone on that host can start it again.
   */
  #guardAgent(prepared: PreparedContainer, force: boolean | undefined) {
    if (prepared.agentOf !== null && !force) {
      throw errors.conflict(
        `This is the agent of ${prepared.agentOf}: this disconnects ${prepared.agentOf}. To reconnect you'll need access to that host (docker start rampart-agent). Pass force to do it anyway.`,
      );
    }
  }

  /**
   * The agent relays an action on its own container, then goes down with it:
   * the tunnel drops before Docker answers. Docker carries the action out
   * all the same (stop, restart and remove finish once the caller is gone).
   */
  #droppedByAgent(prepared: PreparedContainer, error: AppError): boolean {
    return prepared.agentOf !== null && error.status === 503;
  }

  /** Returns false when Docker reports nothing to do (already started/stopped). */
  async act(prepared: PreparedContainer, action: ContainerAction, opts: { force?: boolean | undefined }): Promise<ActResult> {
    this.#environments.requireWritable(prepared.envId);
    if (action !== "start") {
      this.#guardSelf(prepared, opts.force);
      this.#guardAgent(prepared, opts.force);
    }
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
      const mapped = mapDockerError(error);
      if (action !== "start" && this.#droppedByAgent(prepared, mapped)) return { changed: true, disconnected: true };
      throw mapped;
    }
  }

  async remove(
    prepared: PreparedContainer,
    opts: { confirmName: string; force?: boolean | undefined; removeVolumes?: boolean | undefined },
  ): Promise<{ disconnected?: true }> {
    if (prepared.agentOf !== null) {
      // Removing an environment's agent: confirmed with the environment's name.
      if (opts.confirmName !== prepared.agentOf) {
        throw errors.badRequest(`This is the agent of ${prepared.agentOf}: type the environment name exactly to confirm`);
      }
    } else if (opts.confirmName !== prepared.name) {
      throw errors.badRequest("Type the container name exactly to confirm");
    }
    this.#environments.requireWritable(prepared.envId);
    this.#guardSelf(prepared, opts.force);
    try {
      await docker(
        () => prepared.container.remove({ force: opts.force === true, v: opts.removeVolumes === true }),
        DOCKER_ACTION_TIMEOUT_MS,
      );
      return {};
    } catch (error) {
      if (error instanceof AppError && this.#droppedByAgent(prepared, error)) return { disconnected: true };
      throw error;
    }
  }

  /** Before a terminal opens: a read-only agent refuses exec. */
  assertWritable(envId: string): void {
    this.#environments.requireWritable(envId);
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
