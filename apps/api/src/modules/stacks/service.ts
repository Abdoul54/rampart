import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, type Db, eq, schema, type StackRow } from "@bulkhead/db";
import {
  type ComposeCheckResult,
  type ComposeAvailability,
  type ContainerSummary,
  type CreateStackInput,
  envFileNames,
  type StackContainer,
  type StackCounts,
  type StackDetail,
  type StackIssue,
  type StackJob,
  type StackJobKind,
  type StackServiceView,
  type StackStatus,
  type StackSummary,
  type StackValidation,
  type UnmanagedStack,
  type UpdateStackInput,
} from "@bulkhead/shared";
import { AppError, errors } from "../../lib/errors.ts";
import { writeAudit } from "../audit/service.ts";
import type { ContainerService } from "../containers/service.ts";
import type { DockerClients } from "../environments/docker.ts";
import type { EnvironmentService } from "../environments/service.ts";
import { checkCompose } from "../posture/compose-check.ts";
import { COMPOSE_QUICK_TIMEOUT_MS, type ComposeRunner } from "./compose.ts";
import { envScrubber } from "./env-scrub.ts";
import { checkComposeFile } from "./compose-file.ts";
import type { JobOutcome, StackJobs } from "./jobs.ts";

/** Compose commands per job. `down --volumes` only when asked. */
function stepsFor(kind: StackJobKind, opts: { removeVolumes?: boolean | undefined }): string[][] {
  switch (kind) {
    case "deploy":
      return [["up", "--detach", "--remove-orphans"]];
    case "redeploy":
      return [["pull"], ["up", "--detach", "--remove-orphans"]];
    case "pull":
      return [["pull"]];
    case "stop":
      return [["stop"]];
    case "start":
      return [["start"]];
    case "down":
      return [["down", "--remove-orphans", ...(opts.removeVolumes ? ["--volumes"] : [])]];
  }
}

/** Jobs that stop or replace running containers: need `force` when Bulkhead is one of them. */
const SELF_GUARDED: ReadonlySet<StackJobKind> = new Set(["deploy", "redeploy", "stop", "down"]);

export function contentHash(row: Pick<StackRow, "composeYaml" | "envFile">): string {
  return createHash("sha256").update(row.composeYaml).update("\0").update(row.envFile ?? "").digest("hex");
}

function statusOf(containers: ContainerSummary[] | null): StackStatus {
  if (!containers) return "unknown";
  if (containers.length === 0) return "down";
  const running = containers.filter((c) => c.state === "running").length;
  if (running === containers.length) return "running";
  return running === 0 ? "stopped" : "partial";
}

function countsOf(containers: ContainerSummary[] | null): StackCounts {
  return {
    running: containers?.filter((c) => c.state === "running").length ?? 0,
    total: containers?.length ?? 0,
  };
}

function toStackContainer(c: ContainerSummary): StackContainer {
  return { id: c.id, name: c.name, state: c.state, status: c.status, health: c.health };
}

export interface StackActor {
  id: string;
  name: string | null;
}

/**
 * Compose stacks: the file and its .env are stored; everything about what's
 * running is read live from Docker by the compose project label.
 */
export class StackService {
  readonly #db: Db;
  readonly #environments: EnvironmentService;
  readonly #containers: ContainerService;
  readonly #clients: DockerClients;
  readonly #runner: ComposeRunner;
  readonly #jobs: StackJobs;
  readonly #stacksDir: string;
  readonly #now: () => Date;
  #compose: { value: ComposeAvailability; at: number } | undefined;

  constructor(deps: {
    db: Db;
    environments: EnvironmentService;
    containers: ContainerService;
    clients: DockerClients;
    runner: ComposeRunner;
    jobs: StackJobs;
    stacksDir: string;
    now?: () => Date;
  }) {
    this.#db = deps.db;
    this.#environments = deps.environments;
    this.#containers = deps.containers;
    this.#clients = deps.clients;
    this.#runner = deps.runner;
    this.#jobs = deps.jobs;
    this.#stacksDir = deps.stacksDir;
    this.#now = deps.now ?? (() => new Date());
  }

  get jobs(): StackJobs {
    return this.#jobs;
  }

  /** Whether `docker compose` is installed. Cached for a minute. */
  async composeAvailability(): Promise<ComposeAvailability> {
    if (this.#compose && Date.now() - this.#compose.at < 60_000) return this.#compose.value;
    const version = await this.#runner.version();
    const value = { available: version !== null, version };
    this.#compose = { value, at: Date.now() };
    return value;
  }

  #rows(envId: string): StackRow[] {
    return this.#db.select().from(schema.stacks).where(eq(schema.stacks.environmentId, envId)).all();
  }

  require(envId: string, id: string): StackRow {
    const row = this.#db
      .select()
      .from(schema.stacks)
      .where(and(eq(schema.stacks.environmentId, envId), eq(schema.stacks.id, id)))
      .get();
    if (!row) throw errors.notFound("Stack not found");
    return row;
  }

  /** Containers by compose project; null when Docker is unreachable. */
  async #byProject(envId: string): Promise<Map<string, ContainerSummary[]> | null> {
    let list: ContainerSummary[];
    try {
      list = await this.#containers.list(envId);
    } catch (error) {
      if (error instanceof AppError && error.code === "docker_unavailable") return null;
      throw error;
    }
    const map = new Map<string, ContainerSummary[]>();
    for (const c of list) {
      if (!c.stack) continue;
      map.set(c.stack, [...(map.get(c.stack) ?? []), c]);
    }
    return map;
  }

  #summary(row: StackRow, containers: ContainerSummary[] | null): StackSummary {
    return {
      id: row.id,
      name: row.name,
      status: statusOf(containers),
      services: checkComposeFile(row.composeYaml, row.name).services.length,
      containers: countsOf(containers),
      deployedAt: row.deployedAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
      changedSinceDeploy: row.deployedHash !== null && row.deployedHash !== contentHash(row),
      containsSelf: containers?.some((c) => c.isSelf) ?? false,
      lastJob: this.#jobs.latest(row.id),
    };
  }

  async list(envId: string): Promise<{ stacks: StackSummary[]; unmanaged: UnmanagedStack[]; dockerAvailable: boolean }> {
    this.#environments.require(envId);
    const byProject = await this.#byProject(envId);
    const rows = this.#rows(envId).sort((a, b) => a.name.localeCompare(b.name));
    const managed = new Set(rows.map((r) => r.name));
    const unmanaged: UnmanagedStack[] = [...(byProject?.entries() ?? [])]
      .filter(([name]) => !managed.has(name))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, containers]) => ({
        name,
        status: statusOf(containers),
        containers: countsOf(containers),
        containsSelf: containers.some((c) => c.isSelf),
      }));
    return {
      stacks: rows.map((row) => this.#summary(row, byProject ? (byProject.get(row.name) ?? []) : null)),
      unmanaged,
      dockerAvailable: byProject !== null,
    };
  }

  async detail(envId: string, id: string, opts: { canReadFile: boolean }): Promise<StackDetail> {
    const row = this.require(envId, id);
    const byProject = await this.#byProject(envId);
    const containers = byProject ? (byProject.get(row.name) ?? []) : null;
    const { services, images } = checkComposeFile(row.composeYaml, row.name);
    const serviceList: StackServiceView[] = services.map((name) => ({
      name,
      image: images[name] ?? null,
      containers: (containers ?? []).filter((c) => c.service === name).map(toStackContainer),
    }));
    // Containers of services no longer in the file (orphans until the next deploy).
    for (const c of containers ?? []) {
      const service = c.service ?? c.name;
      if (services.includes(service)) continue;
      const existing = serviceList.find((s) => s.name === service);
      if (existing) existing.containers.push(toStackContainer(c));
      else serviceList.push({ name: service, image: c.image, containers: [toStackContainer(c)] });
    }
    return {
      ...this.#summary(row, containers),
      composeYaml: opts.canReadFile ? row.composeYaml : null,
      envNames: envFileNames(row.envFile ?? ""),
      serviceList,
    };
  }

  /** Static checks, then `docker compose config` (when compose is installed). */
  async validate(envId: string, input: { name: string; composeYaml: string; env: string | null }): Promise<StackValidation> {
    const env = this.#environments.require(envId);
    const check = checkComposeFile(input.composeYaml, input.name);
    if (check.issues.length) return { ok: false, issues: check.issues };
    if (!(await this.composeAvailability()).available) return { ok: true, services: check.services };

    const dir = join(this.#stacksDir, ".validate", randomUUID());
    try {
      await this.#writeFiles(dir, { composeYaml: input.composeYaml, envFile: input.env });
      const scrub = envScrubber(input.env);
      const output: string[] = [];
      const result = await this.#runner.run({
        endpoint: env.endpoint,
        project: input.name,
        dir,
        args: ["config", "--quiet"],
        onLine: (line) => {
          if (line.trim() && output.length < 20) output.push(scrub(line.trim()));
        },
        timeoutMs: COMPOSE_QUICK_TIMEOUT_MS,
      });
      if (result.exitCode === 0 && !result.error) return { ok: true, services: check.services };
      const issues: StackIssue[] = output.length
        ? output.map((message) => ({ message }))
        : [{ message: scrub(result.error ?? "docker compose rejected the file") }];
      return { ok: false, issues };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** The posture rules on a compose file, before it runs (not stored). */
  async check(envId: string, input: { name: string; composeYaml: string; env: string | null }): Promise<ComposeCheckResult> {
    const env = this.#environments.require(envId);
    return checkCompose({ client: this.#clients.get(env), project: input.name, composeYaml: input.composeYaml, envText: input.env });
  }

  async #assertValid(envId: string, input: { name: string; composeYaml: string; env: string | null }): Promise<void> {
    const result = await this.validate(envId, input);
    if (!result.ok) {
      throw errors.validation(
        result.issues.map((i) => ({ path: "composeYaml", message: i.line ? `Line ${i.line}: ${i.message}` : i.message })),
      );
    }
  }

  async create(envId: string, input: CreateStackInput, actor: StackActor): Promise<StackRow> {
    this.#environments.require(envId);
    if (this.#rows(envId).some((r) => r.name === input.name)) {
      throw errors.conflict("A stack with that name already exists in this environment");
    }
    const byProject = await this.#byProject(envId);
    if (byProject?.has(input.name)) {
      throw errors.conflict(`A compose project named "${input.name}" is already running here, outside Bulkhead`);
    }
    await this.#assertValid(envId, { name: input.name, composeYaml: input.composeYaml, env: input.env ?? null });
    const now = this.#now();
    const row: StackRow = {
      id: randomUUID(),
      environmentId: envId,
      name: input.name,
      composeYaml: input.composeYaml,
      envFile: input.env ? input.env : null,
      gitRepo: null,
      gitRef: null,
      deployedAt: null,
      deployedHash: null,
      createdBy: actor.id,
      createdAt: now,
      updatedAt: now,
    };
    try {
      this.#db.insert(schema.stacks).values(row).run();
    } catch (error) {
      const e = error as { code?: unknown; cause?: { code?: unknown } };
      if ((e.code ?? e.cause?.code) === "SQLITE_CONSTRAINT_UNIQUE") {
        throw errors.conflict("A stack with that name already exists in this environment");
      }
      throw error;
    }
    return row;
  }

  async update(envId: string, id: string, input: UpdateStackInput): Promise<{ row: StackRow; envChanged: boolean }> {
    const current = this.require(envId, id);
    if (this.#jobs.isRunning(id)) throw errors.conflict("Wait for the running operation to finish");
    const envFile = input.env === undefined ? current.envFile : input.env || null;
    await this.#assertValid(envId, { name: current.name, composeYaml: input.composeYaml, env: envFile });
    const updatedAt = this.#now();
    this.#db
      .update(schema.stacks)
      .set({ composeYaml: input.composeYaml, envFile, updatedAt })
      .where(eq(schema.stacks.id, id))
      .run();
    return { row: { ...current, composeYaml: input.composeYaml, envFile, updatedAt }, envChanged: envFile !== current.envFile };
  }

  /** Forget a stack. Refused while it has containers: bring it down first. */
  async remove(envId: string, id: string, confirmName: string): Promise<StackRow> {
    const row = this.require(envId, id);
    if (confirmName !== row.name) throw errors.badRequest("Type the stack's name to confirm");
    if (this.#jobs.isRunning(id)) throw errors.conflict("Wait for the running operation to finish");
    const byProject = await this.#byProject(envId);
    if (!byProject) throw errors.dockerUnavailable("Docker is unreachable: can't check whether the stack is down");
    if ((byProject.get(row.name) ?? []).length > 0) {
      throw errors.conflict("The stack still has containers: bring it down first");
    }
    this.#db.delete(schema.stacks).where(eq(schema.stacks.id, id)).run();
    await rm(join(this.#stacksDir, row.id), { recursive: true, force: true });
    this.#jobs.forget(id);
    return row;
  }

  async #writeFiles(dir: string, files: { composeYaml: string; envFile: string | null }): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    await writeFile(join(dir, "compose.yml"), files.composeYaml, { mode: 0o600 });
    const envPath = join(dir, ".env");
    if (files.envFile) {
      await writeFile(envPath, files.envFile, { mode: 0o600 });
      await chmod(envPath, 0o600);
    } else {
      await rm(envPath, { force: true });
    }
  }

  /**
   * Start a compose job. Permission per kind is checked by the route; here:
   * compose installed, one job at a time, Bulkhead's own container needs
   * `force`, redeploy only replays what an admin deployed, down needs the name.
   */
  async startJob(
    envId: string,
    id: string,
    kind: StackJobKind,
    opts: {
      force?: boolean | undefined;
      removeVolumes?: boolean | undefined;
      confirmName?: string | undefined;
      /** Deploy/redeploy: how many pre-deploy findings the user saw. */
      acknowledgedFindings?: number | undefined;
      actor: StackActor;
    },
  ): Promise<{ row: StackRow; job: StackJob; check: ComposeCheckResult | null }> {
    const env = this.#environments.require(envId);
    const row = this.require(envId, id);
    if (kind === "down" && opts.confirmName !== row.name) throw errors.badRequest("Type the stack's name to confirm");
    if (this.#jobs.isRunning(id)) throw errors.conflict("Another operation is already running on this stack");
    const compose = await this.composeAvailability();
    if (!compose.available) {
      throw new AppError(503, "internal", "docker compose isn't installed where Bulkhead runs");
    }
    const hash = contentHash(row);
    if (kind === "redeploy") {
      if (!row.deployedHash) throw errors.conflict("This stack hasn't been deployed yet: an admin needs to deploy it");
      if (row.deployedHash !== hash) {
        throw errors.conflict("The file changed since the last deploy: an admin needs to deploy it");
      }
    }
    if (SELF_GUARDED.has(kind) && !opts.force) {
      const byProject = await this.#byProject(envId);
      if ((byProject?.get(row.name) ?? []).some((c) => c.isSelf)) {
        throw errors.conflict("This stack runs Bulkhead itself: confirm with force to continue");
      }
    }

    // Warn-only pre-deploy check: any number of findings may proceed, but the
    // user must have seen the current ones (block mode arrives with policies).
    let check: ComposeCheckResult | null = null;
    if (kind === "deploy" || kind === "redeploy") {
      check = await this.check(envId, { name: row.name, composeYaml: row.composeYaml, env: row.envFile });
      const total = check.findings.length;
      if (total > 0 && opts.acknowledgedFindings !== total) {
        throw errors.conflict(`The pre-deploy check found ${total} finding${total === 1 ? "" : "s"}: review them before deploying`);
      }
    }

    const dir = join(this.#stacksDir, row.id);
    await this.#writeFiles(dir, row);
    const steps = stepsFor(kind, opts);
    const started = Date.now();
    const scrub = envScrubber(row.envFile);

    const job = this.#jobs.start(
      id,
      kind,
      opts.actor.name,
      async ({ line, signal }): Promise<JobOutcome> => {
        for (const args of steps) {
          line(`$ docker compose ${args.join(" ")}`);
          const result = await this.#runner.run({
            endpoint: env.endpoint,
            project: row.name,
            dir,
            args,
            onLine: (text) => line(scrub(text)),
            signal,
          });
          if (result.error || result.exitCode !== 0) {
            return { status: "failed", exitCode: result.exitCode, error: result.error === undefined ? undefined : scrub(result.error) };
          }
        }
        return { status: "succeeded", exitCode: 0 };
      },
      (finished) => {
        if (finished.status === "succeeded" && (kind === "deploy" || kind === "redeploy")) {
          this.#db
            .update(schema.stacks)
            .set({ deployedAt: this.#now(), deployedHash: hash })
            .where(eq(schema.stacks.id, id))
            .run();
        }
        writeAudit(this.#db, {
          action: "stacks.job_finished",
          userId: opts.actor.id,
          targetType: "stack",
          targetRef: row.id,
          envId,
          ip: null,
          metadata: {
            jobId: finished.id,
            kind,
            name: row.name,
            status: finished.status,
            exitCode: finished.exitCode,
            error: finished.error,
            durationMs: Date.now() - started,
            outcome: finished.status === "succeeded" ? "success" : "error",
          },
        });
      },
    );
    return { row, job, check };
  }
}

/**
 * Jobs cut short by a crash or restart have a start row but no
 * stacks.job_finished: record them as interrupted so the trail is complete.
 */
export function recordInterruptedJobs(db: Db, now: () => Date = () => new Date()): number {
  const rows = db.$client
    .prepare(
      `SELECT s.user_id, s.target_ref, s.env_id, s.created_at, s.action,
              json_extract(s.metadata, '$.jobId') AS job_id,
              json_extract(s.metadata, '$.name') AS name
         FROM audit_log s
        WHERE s.action IN ('stacks.deploy','stacks.redeploy','stacks.pull','stacks.stop','stacks.start','stacks.down')
          AND s.outcome = 'success'
          AND json_extract(s.metadata, '$.jobId') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM audit_log e
             WHERE e.action = 'stacks.job_finished'
               AND json_extract(e.metadata, '$.jobId') = json_extract(s.metadata, '$.jobId'))`,
    )
    .all() as { user_id: string | null; target_ref: string | null; env_id: string | null; created_at: number; action: string; job_id: string; name: string | null }[];
  for (const r of rows) {
    writeAudit(db, {
      action: "stacks.job_finished",
      userId: r.user_id,
      targetType: "stack",
      targetRef: r.target_ref,
      envId: r.env_id,
      ip: null,
      metadata: {
        jobId: r.job_id,
        kind: r.action.slice("stacks.".length),
        name: r.name,
        status: "interrupted",
        exitCode: null,
        error: "Bulkhead restarted while it ran",
        durationMs: now().getTime() - r.created_at,
        outcome: "error",
      },
    });
  }
  return rows.length;
}
