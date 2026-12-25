import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, type Db, eq, type FindingRow, schema, type StackRow } from "@rampart/db";
import { acceptanceCovers, blockingKeys, type GateItem, type GateResult, type ImageScanFacts } from "@rampart/policy";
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
} from "@rampart/shared";
import { AppError, errors } from "../../lib/errors.ts";
import { writeAudit } from "../audit/service.ts";
import type { ContainerService } from "../containers/service.ts";
import type { DockerClients } from "../environments/docker.ts";
import type { EnvironmentService } from "../environments/service.ts";
import type { NotificationFact } from "../notifications/facts.ts";
import type { PolicyService, ResolvedPolicy } from "../policies/service.ts";
import { checkCompose } from "../posture/compose-check.ts";
import { COMPOSE_QUICK_TIMEOUT_MS, type ComposeRunner } from "./compose.ts";
import { envScrubber } from "./env-scrub.ts";
import { checkComposeFile } from "./compose-file.ts";
import { JOB_LOG_CHECKPOINT_MS, StackJobLogs } from "./job-logs.ts";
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

/** Jobs that stop or replace running containers: need `force` when Rampart is one of them. */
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

/** Blocking items as message lines: rule, title and subject only (never the detail). */
function gateLines(items: GateItem[]): string[] {
  return items.filter((i) => i.status === "blocking").map((i) => `${i.ruleId ? `${i.ruleId} ` : ""}${i.title} (${i.subject})`);
}

/** 409 policy_blocked: one issue per blocking item, with how to fix it. The route reads `gate` for the audit row. */
export class PolicyBlockedError extends AppError {
  readonly gate: GateResult;
  constructor(gate: GateResult, message: string) {
    super(
      409,
      "policy_blocked",
      message,
      gate.items
        .filter((i) => i.status === "blocking")
        .map((i) => ({
          path: `${i.service ?? i.subject}/${i.ruleId ?? "image"}`,
          message: `${i.title}: ${i.detail}${i.remediation?.text ? `. Fix: ${i.remediation.text}` : ""}`,
        })),
    );
    this.gate = gate;
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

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
  readonly #logs: StackJobLogs;
  readonly #checkpointMs: number;
  readonly #stacksDir: string;
  readonly #policies: PolicyService;
  readonly #now: () => Date;
  #compose: { value: ComposeAvailability; at: number } | undefined;
  /** Image rules before deploy: facts from each image's latest scan (set by the scanner). */
  imageFacts: ((envId: string, images: { imageId: string; repositories: string[] }[]) => Map<string, ImageScanFacts>) | null = null;
  /** Blocked deploys and break-glass overrides (notifications). */
  notify: (fact: NotificationFact) => void = () => {};

  constructor(deps: {
    db: Db;
    environments: EnvironmentService;
    containers: ContainerService;
    clients: DockerClients;
    runner: ComposeRunner;
    jobs: StackJobs;
    /** Kept output of jobs (default: in this db). */
    logs?: StackJobLogs;
    /** How often a running job's output is saved (default JOB_LOG_CHECKPOINT_MS). */
    checkpointMs?: number;
    stacksDir: string;
    policies: PolicyService;
    now?: () => Date;
  }) {
    this.#db = deps.db;
    this.#environments = deps.environments;
    this.#containers = deps.containers;
    this.#clients = deps.clients;
    this.#runner = deps.runner;
    this.#jobs = deps.jobs;
    this.#logs = deps.logs ?? new StackJobLogs(deps.db);
    this.#checkpointMs = deps.checkpointMs ?? JOB_LOG_CHECKPOINT_MS;
    this.#stacksDir = deps.stacksDir;
    this.#policies = deps.policies;
    this.#now = deps.now ?? (() => new Date());
  }

  get jobs(): StackJobs {
    return this.#jobs;
  }

  get logs(): StackJobLogs {
    return this.#logs;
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

  /** The managed stacks of an environment (stored rows only). */
  rows(envId: string): StackRow[] {
    this.#environments.require(envId);
    return this.#rows(envId);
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
    const { state } = this.#policies.stackPolicy(row);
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
      // After a restart nothing is in memory: the latest kept log stands in.
      lastJob: this.#jobs.latest(row.id) ?? this.#logs.latest(row.id),
      policy: state.effective.name,
      overridden: state.deployOverride !== null || state.policyOverride !== null,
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
      policyState: this.#policies.stackPolicy(row).state,
      // Same audience as the output itself (operators): it can name images, volumes and errors.
      lastDeploy: opts.canReadFile ? this.#logs.latest(row.id, ["deploy", "redeploy"]) : null,
    };
  }

  /** Static checks, then `docker compose config` (when compose is installed). */
  async validate(envId: string, input: { name: string; composeYaml: string; env: string | null }): Promise<StackValidation> {
    const env = this.#environments.require(envId);
    const check = checkComposeFile(input.composeYaml, input.name, { agent: env.type === "agent" });
    if (check.issues.length) return { ok: false, issues: check.issues };
    const valid: StackValidation = { ok: true, services: check.services, warnings: check.warnings };
    if (!(await this.composeAvailability()).available) return valid;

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
      if (result.exitCode === 0 && !result.error) return valid;
      const issues: StackIssue[] = output.length
        ? output.map((message) => ({ message }))
        : [{ message: scrub(result.error ?? "docker compose rejected the file") }];
      return { ok: false, issues };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * The posture rules and the gate on a compose file, before it runs (not
   * stored). The policy is the stack's effective one (`stack`), else
   * `policy`, else the environment's (a new stack).
   */
  async check(
    envId: string,
    input: { name: string; composeYaml: string; env: string | null },
    opts: { stack?: StackRow | null; policy?: ResolvedPolicy } = {},
  ): Promise<ComposeCheckResult> {
    const env = this.#environments.require(envId);
    const policy = opts.policy ?? (opts.stack ? this.#policies.stackPolicy(opts.stack).effective : this.#policies.environmentPolicy(envId));
    const accepted = this.#acceptances(envId);
    const imageFacts = this.imageFacts;
    return checkCompose({
      client: this.#clients.get(env),
      project: input.name,
      composeYaml: input.composeYaml,
      envText: input.env,
      policy,
      imageFacts: imageFacts ? (images) => imageFacts(envId, images) : null,
      accepted: (subject, found) => {
        const acceptance = accepted.get(`${subject}\n${found.ruleId}`);
        return acceptance !== undefined && acceptanceCovers(acceptance, found);
      },
    });
  }

  /** Active risk acceptances in an environment, by `subject\nruleId`. */
  #acceptances(envId: string): Map<string, Pick<FindingRow, "detail" | "acceptedSecrets">> {
    const now = this.#now().getTime();
    const rows = this.#db
      .select({
        ruleId: schema.findings.ruleId,
        targetRef: schema.findings.targetRef,
        acceptedUntil: schema.findings.acceptedUntil,
        detail: schema.findings.detail,
        acceptedSecrets: schema.findings.acceptedSecrets,
      })
      .from(schema.findings)
      .where(and(eq(schema.findings.environmentId, envId), eq(schema.findings.status, "accepted")))
      .all();
    return new Map(rows.filter((r) => r.acceptedUntil && r.acceptedUntil.getTime() > now).map((r) => [`${r.targetRef}\n${r.ruleId}`, r]));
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
      throw errors.conflict(`A compose project named "${input.name}" is already running here, outside Rampart`);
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
      policyId: null,
      policyOverrideId: null,
      deployOverrideId: null,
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
   * compose installed, one job at a time, Rampart's own container needs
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
      /** Deploy/redeploy: how many gate items (warnings and blocking) the user saw. */
      acknowledgedFindings?: number | undefined;
      /** Break-glass: past a blocking policy, with a reason and the blocking items as shown. */
      override?: { reason: string; blockingKeys: string[] } | undefined;
      /** The caller holds policies:override in this environment (the route checks it). */
      canOverride?: boolean;
      actor: StackActor;
    },
  ): Promise<{ row: StackRow; job: StackJob; check: ComposeCheckResult | null; override: { id: string; items: GateItem[] } | null }> {
    const env = this.#environments.requireWritable(envId);
    const row = this.require(envId, id);
    if (kind === "down" && opts.confirmName !== row.name) throw errors.badRequest("Type the stack's name to confirm");
    if (this.#jobs.isRunning(id)) throw errors.conflict("Another operation is already running on this stack");
    const compose = await this.composeAvailability();
    if (!compose.available) {
      throw new AppError(503, "internal", "docker compose isn't installed where Rampart runs");
    }
    const hash = contentHash(row);
    if (kind === "redeploy") {
      if (!row.deployedHash) throw errors.conflict("This stack hasn't been deployed yet: an admin needs to deploy it");
      if (row.deployedHash !== hash) {
        throw errors.conflict("The file changed since the last deploy: an admin needs to deploy it");
      }
    }
    if (env.type === "agent" && (kind === "deploy" || kind === "redeploy")) {
      // Saved before the rule, or edited elsewhere: an agent's host can't use relative bind sources.
      const { issues } = checkComposeFile(row.composeYaml, row.name, { agent: true });
      if (issues.length) {
        throw errors.validation(issues.map((i) => ({ path: "composeYaml", message: i.line ? `Line ${i.line}: ${i.message}` : i.message })));
      }
    }
    if (SELF_GUARDED.has(kind) && !opts.force) {
      const byProject = await this.#byProject(envId);
      if ((byProject?.get(row.name) ?? []).some((c) => c.isSelf)) {
        throw errors.conflict("This stack runs Rampart itself: confirm with force to continue");
      }
    }

    // The gate: the stack's effective policy on what this deploy would run.
    // Blocking items stop it unless an admin overrides with a reason (and the
    // exact blocking items they were shown); warnings must have been seen.
    let check: ComposeCheckResult | null = null;
    let override: { id: string; items: GateItem[] } | null = null;
    let policy: ResolvedPolicy | null = null;
    if (kind === "deploy" || kind === "redeploy") {
      policy = this.#policies.stackPolicy(row).effective;
      check = await this.check(envId, { name: row.name, composeYaml: row.composeYaml, env: row.envFile }, { policy });
      const gate = check.gate;
      if (gate.blocked) {
        const keys = blockingKeys(gate);
        const what = `Blocked by policy ${gate.policy}: ${plural(keys.length, "blocking finding")}`;
        if (!opts.override) {
          this.notify({ type: "deploy.blocked", envId, stackId: row.id, stackName: row.name, policy: gate.policy, blocking: gateLines(gate.items), actorId: opts.actor.id || null });
          throw new PolicyBlockedError(gate, `${what}. ${opts.canOverride ? "Fix them, accept the risk, or override with a reason." : "Fix them, or ask an admin to accept the risk or override."}`);
        }
        if (!opts.canOverride) throw errors.forbidden("Only an admin can deploy past a blocking policy");
        const shown = new Set(opts.override.blockingKeys);
        if (shown.size !== keys.length || keys.some((k) => !shown.has(k))) {
          throw new PolicyBlockedError(gate, `${what}, and they changed since you reviewed them: review them again`);
        }
      } else if (opts.override) {
        throw errors.conflict("Nothing blocks this deploy any more: deploy without an override");
      }
      const toAcknowledge = gate.counts.blocking + gate.counts.warning;
      if (toAcknowledge > 0 && opts.acknowledgedFindings !== toAcknowledge) {
        throw errors.conflict(`The pre-deploy check found ${plural(toAcknowledge, "finding")}: review them before deploying`);
      }
      if (gate.blocked && opts.override && policy) {
        const items = gate.items.filter((i) => i.status === "blocking");
        override = { id: this.#policies.recordDeployOverride(row, policy, opts.override.reason, items, { id: opts.actor.id }), items };
        this.notify({ type: "policy.break_glass", envId, stackId: row.id, stackName: row.name, policy: gate.policy, blocking: gateLines(items), reason: opts.override.reason, actorId: opts.actor.id || null });
      }
    }

    const dir = join(this.#stacksDir, row.id);
    await this.#writeFiles(dir, row);
    const steps = stepsFor(kind, opts);
    const started = Date.now();
    const scrub = envScrubber(row.envFile);

    const job = this.#jobs.start(
      envId,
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
      (finished, output) => {
        // Keep the output (already scrubbed line by line) so a failure can be read after the job.
        // Never let a storage problem cost the audit row below.
        try {
          this.#logs.save(row, finished, output);
        } catch (error) {
          console.error(`stacks: couldn't keep the output of job ${finished.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (finished.status === "succeeded" && (kind === "deploy" || kind === "redeploy")) {
          this.#db
            .update(schema.stacks)
            .set({ deployedAt: this.#now(), deployedHash: hash })
            .where(eq(schema.stacks.id, id))
            .run();
          // What's running now went past the policy (banner), or didn't: a clean deploy ends the previous override.
          this.#policies.setDeployOverride(id, override?.id ?? null);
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
      // Save the output as it comes: a crash or kill keeps it up to the last save.
      { everyMs: this.#checkpointMs, write: (running, output) => this.#logs.checkpoint(row, running, output, this.#now()) },
    );
    return { row, job, check, override };
  }
}

/**
 * Jobs cut short by a crash or restart have a start row but no
 * stacks.job_finished: record them as interrupted so the trail is complete.
 * Their kept output (saved while they ran) is marked interrupted too, and
 * ends at its last save, which is also when the audit row says they stopped.
 */
export function recordInterruptedJobs(db: Db, now: () => Date = () => new Date()): number {
  new StackJobLogs(db).recoverInterrupted();
  const rows = db.$client
    .prepare(
      `SELECT s.user_id, s.target_ref, s.env_id, s.created_at, s.action,
              json_extract(s.metadata, '$.jobId') AS job_id,
              json_extract(s.metadata, '$.name') AS name,
              l.finished_at AS last_save
         FROM audit_log s
         LEFT JOIN stack_job_logs l ON l.id = json_extract(s.metadata, '$.jobId')
        WHERE s.action IN ('stacks.deploy','stacks.redeploy','stacks.pull','stacks.stop','stacks.start','stacks.down')
          AND s.outcome = 'success'
          AND json_extract(s.metadata, '$.jobId') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM audit_log e
             WHERE e.action = 'stacks.job_finished'
               AND json_extract(e.metadata, '$.jobId') = json_extract(s.metadata, '$.jobId'))`,
    )
    .all() as {
    user_id: string | null;
    target_ref: string | null;
    env_id: string | null;
    created_at: number;
    action: string;
    job_id: string;
    name: string | null;
    last_save: number | null;
  }[];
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
        error: "Rampart restarted while it ran",
        durationMs: (r.last_save ?? now().getTime()) - r.created_at,
        outcome: "error",
      },
    });
  }
  return rows.length;
}
