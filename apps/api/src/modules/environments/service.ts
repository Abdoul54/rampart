import { randomUUID } from "node:crypto";
import { DEFAULT_POLICY_ID } from "@rampart/policy";
import { type Db, type EnvironmentRow, eq, schema, sql } from "@rampart/db";
import { type AgentMode, DEFAULT_DOCKER_SOCKET, normalizeEndpoint } from "@rampart/shared";
import { AGENT_READ_ONLY_MESSAGE } from "../../lib/docker-call.ts";
import { AppError, errors } from "../../lib/errors.ts";
import type { DockerClients } from "./docker.ts";
import { type HealthMonitor, probeDocker } from "./health.ts";

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | undefined;
  return e?.code === "SQLITE_CONSTRAINT_UNIQUE" || e?.cause?.code === "SQLITE_CONSTRAINT_UNIQUE";
}

/**
 * Environment config (CRUD) and first-run detection. Deleting an environment
 * only removes Rampart's record and its scoped role grants; nothing on the
 * Docker host is touched.
 */
export class EnvironmentService {
  readonly #db: Db;
  readonly #monitor: HealthMonitor;
  readonly #clients: DockerClients;
  readonly #now: () => Date;
  /** After an environment is deleted (the agents module closes its tunnel and socket). */
  readonly onRemoved: ((row: EnvironmentRow) => void)[] = [];
  /**
   * The mode an agent environment's agent last reported (the agents module).
   * Display only: the agent's own allowlist enforces it. Rampart uses it to
   * refuse up front, with a clear message, what the agent would refuse anyway.
   */
  agentMode: ((envId: string) => AgentMode | null) | null = null;
  /** Set by the agents module: the container an agent environment's connected agent reported. */
  agentContainer: ((envId: string) => string | null) | null = null;

  constructor(deps: { db: Db; monitor: HealthMonitor; clients: DockerClients; now?: () => Date }) {
    this.#db = deps.db;
    this.#monitor = deps.monitor;
    this.#clients = deps.clients;
    this.#now = deps.now ?? (() => new Date());
  }

  list(): EnvironmentRow[] {
    return this.#db
      .select()
      .from(schema.environments)
      .orderBy(sql`lower(${schema.environments.name})`)
      .all();
  }

  get(id: string): EnvironmentRow | undefined {
    return this.#db.select().from(schema.environments).where(eq(schema.environments.id, id)).get();
  }

  require(id: string): EnvironmentRow {
    const row = this.get(id);
    if (!row) throw errors.notFound("Environment not found");
    return row;
  }

  /**
   * The environment, for a change on its Docker host: refused when it is an
   * agent that reports read-only (the agent would refuse it too; this says so
   * before a job, a prune or a terminal starts).
   */
  requireWritable(id: string): EnvironmentRow {
    const row = this.require(id);
    if (row.type === "agent" && this.agentMode?.(row.id) === "read-only") {
      throw new AppError(403, "agent_read_only", AGENT_READ_ONLY_MESSAGE);
    }
    return row;
  }

  #assertNameFree(name: string, exceptId?: string): void {
    const clash = this.#db
      .select({ id: schema.environments.id })
      .from(schema.environments)
      .where(sql`lower(${schema.environments.name}) = lower(${name})`)
      .get();
    if (clash && clash.id !== exceptId) {
      throw errors.conflict("An environment with that name already exists");
    }
  }

  create(input: { name: string; endpoint: string }): EnvironmentRow {
    this.#assertNameFree(input.name);
    const now = this.#now();
    const row: EnvironmentRow = {
      id: randomUUID(),
      name: input.name,
      type: "local",
      endpoint: input.endpoint,
      status: "unknown",
      lastSeenAt: null,
      policyId: DEFAULT_POLICY_ID,
      createdAt: now,
      updatedAt: now,
    };
    try {
      this.#db.insert(schema.environments).values(row).run();
    } catch (error) {
      if (isUniqueViolation(error)) throw errors.conflict("An environment with that name already exists");
      throw error;
    }
    void this.#monitor.check(row);
    return row;
  }

  update(id: string, input: { name?: string | undefined; endpoint?: string | undefined }) {
    const current = this.require(id);
    if (current.type === "agent" && input.endpoint !== undefined && input.endpoint !== current.endpoint) {
      throw errors.badRequest("An agent environment's endpoint is managed by Rampart: re-enroll the agent instead");
    }
    if (input.name !== undefined) this.#assertNameFree(input.name, id);
    const endpointChanged = input.endpoint !== undefined && input.endpoint !== current.endpoint;

    const changes: Partial<EnvironmentRow> = { updatedAt: this.#now() };
    if (input.name !== undefined) changes.name = input.name;
    if (endpointChanged) {
      // New target: previous liveness says nothing about it.
      Object.assign(changes, { endpoint: input.endpoint, status: "unknown", lastSeenAt: null });
    }
    try {
      this.#db.update(schema.environments).set(changes).where(eq(schema.environments.id, id)).run();
    } catch (error) {
      if (isUniqueViolation(error)) throw errors.conflict("An environment with that name already exists");
      throw error;
    }

    const updated = this.require(id);
    if (endpointChanged) {
      this.#monitor.forget(id);
      void this.#monitor.check(updated);
    }
    const changed = [
      ...(input.name !== undefined && input.name !== current.name ? ["name"] : []),
      ...(endpointChanged ? ["endpoint"] : []),
    ];
    return { row: updated, previousName: current.name, changed };
  }

  /** Requires the exact name, typed by the user, to confirm. */
  remove(id: string, confirmName: string): EnvironmentRow {
    const current = this.require(id);
    if (confirmName !== current.name) {
      throw errors.badRequest("Type the environment name exactly to confirm");
    }
    // user_roles grants scoped to this environment go with it (ON DELETE CASCADE).
    this.#db.delete(schema.environments).where(eq(schema.environments.id, id)).run();
    this.#monitor.forget(id);
    for (const removed of this.onRemoved) removed(current);
    return current;
  }

  /** Probe an endpoint without saving it. */
  testConnection(endpoint: string) {
    return probeDocker(this.#clients.ephemeral(endpoint), this.#now);
  }

  /**
   * The endpoint Rampart itself would use for local Docker: DOCKER_HOST if it
   * is a supported value, else the default socket.
   */
  static suggestedEndpoint(dockerHost: string | undefined): string {
    return (dockerHost && normalizeEndpoint(dockerHost)) || DEFAULT_DOCKER_SOCKET;
  }

  /**
   * First run only: create "local" if Docker answers at the suggested endpoint.
   * Returns the created row, or null (already configured, or not reachable).
   */
  async detectLocal(dockerHost: string | undefined): Promise<EnvironmentRow | null> {
    if (this.list().length > 0) return null;
    if (dockerHost && !normalizeEndpoint(dockerHost)) {
      console.warn(
        "[environments] DOCKER_HOST is set to an unsupported endpoint; only unix:// and tcp:// are supported for now",
      );
      return null;
    }
    const endpoint = EnvironmentService.suggestedEndpoint(dockerHost);
    const probe = await this.testConnection(endpoint);
    if (probe.status !== "online") {
      console.log(
        `[environments] no Docker found at the default endpoint (${probe.error?.code}); add one under Settings > Environments`,
      );
      return null;
    }
    const row = this.create({ name: "local", endpoint });
    console.log(`[environments] created "local" (Docker ${probe.host?.dockerVersion})`);
    return row;
  }
}
