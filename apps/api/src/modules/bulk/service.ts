import type { Db } from "@rampart/db";
import {
  BULK_OPERATIONS,
  BULK_PERMISSION,
  type BulkInput,
  type BulkItem,
  type BulkItemResult,
  type BulkJob,
  type BulkOperation,
  can,
  type ContainerAction,
  type ContainerState,
  containerSkipReason,
  countResults,
  imageDisplayName,
  imageSkipReason,
  type JobInfo,
  networkSkipReason,
  volumeSkipReason,
} from "@rampart/shared";
import { type JobContext, type JobOutcome, JobRunner } from "../../lib/jobs.ts";
import { type PacerOptions, RequestPacer } from "../../lib/pacer.ts";
import { loadRoleAssignments } from "../../lib/session.ts";
import { writeAudit } from "../audit/service.ts";
import type { ContainerService } from "../containers/service.ts";
import { mapLimit } from "../containers/stats.ts";
import type { EnvironmentService } from "../environments/service.ts";
import type { ImageService } from "../images/service.ts";
import type { NetworkService } from "../networks/service.ts";
import type { UserAccess } from "../users/access.ts";
import type { VolumeService } from "../volumes/service.ts";
import { auditItem, type BulkActor, DONE, type ItemOutcome, outcomeOfError, skipped } from "./items.ts";

/** Items acted on at the same time. */
export const BULK_CONCURRENCY = 4;
/**
 * On an agent environment, items started per second. Each takes a few
 * requests, and the agent's tunnel refuses more than 100 a second.
 */
export const BULK_AGENT_PACE: PacerOptions = { inFlight: BULK_CONCURRENCY, perSecond: 15, burst: 15 };

/** Audit action of the request that starts one: "containers.stop" -> "containers.bulk_stop". */
export const bulkAuditAction = (operation: BulkOperation) => operation.replace(".", ".bulk_");
const finishedAction = (operation: BulkOperation) => `${bulkAuditAction(operation)}_finished`;

/** One item, looked up in Docker just now. */
interface Target {
  type: "container" | "image" | "volume" | "network";
  ref: string;
  name: string;
  metadata: Record<string, unknown>;
  /** Why it's left alone, if it is. */
  skip: string | null;
  act: () => Promise<{ skip?: string; metadata?: Record<string, unknown> }>;
}

const TARGET_TYPE = { containers: "container", images: "image", volumes: "volume", networks: "network" } as const;

/**
 * Bulk actions on Docker resources: one background job per environment. Each
 * item goes through the same service as the single action (same guards, same
 * audit action), four at a time, after checking that the user may still do it.
 * Rampart's own containers, what they use, and an environment's own agent are
 * always skipped: those keep their dedicated confirmations.
 */
export class BulkService {
  readonly #db: Db;
  readonly #environments: EnvironmentService;
  readonly #containers: ContainerService;
  readonly #images: ImageService;
  readonly #volumes: VolumeService;
  readonly #networks: NetworkService;
  readonly #access: UserAccess;
  readonly #agentPace: PacerOptions;
  readonly #now: () => Date;
  readonly jobs: JobRunner<BulkOperation>;
  /** Results of the latest job per environment (the runner keeps only its state). */
  readonly #results = new Map<string, { jobId: string; total: number; results: (BulkItemResult | undefined)[] }>();

  constructor(deps: {
    db: Db;
    environments: EnvironmentService;
    containers: ContainerService;
    images: ImageService;
    volumes: VolumeService;
    networks: NetworkService;
    access: UserAccess;
    agentPace?: PacerOptions;
    now?: () => Date;
  }) {
    this.#db = deps.db;
    this.#environments = deps.environments;
    this.#containers = deps.containers;
    this.#images = deps.images;
    this.#volumes = deps.volumes;
    this.#networks = deps.networks;
    this.#access = deps.access;
    this.#agentPace = deps.agentPace ?? BULK_AGENT_PACE;
    this.#now = deps.now ?? (() => new Date());
    this.jobs = new JobRunner<BulkOperation>({ now: this.#now });
  }

  /** The environment's latest bulk action, without its per-item results. */
  latest(envId: string): BulkJob | null {
    const job = this.jobs.latest(envId);
    return job ? this.#view(envId, job, false) : null;
  }

  /** The same with its results. Null when it isn't this environment's latest. */
  job(envId: string, jobId: string): BulkJob | null {
    const job = this.jobs.latest(envId);
    return job?.id === jobId ? this.#view(envId, job, true) : null;
  }

  #view(envId: string, job: JobInfo<BulkOperation>, withResults: boolean): BulkJob {
    const state = this.#results.get(envId);
    const results = (state?.results ?? []).filter((r) => r !== undefined);
    return { ...job, total: state?.total ?? 0, counts: countResults(results), results: withResults ? results : null };
  }

  /** Start one. 409 while another runs in this environment; 403 on a read-only agent. */
  start(envId: string, operation: BulkOperation, input: BulkInput, actor: BulkActor): BulkJob {
    const env = this.#environments.requireWritable(envId);
    const { items } = input;
    const results: (BulkItemResult | undefined)[] = new Array(items.length).fill(undefined);
    const pacer = env.type === "agent" ? new RequestPacer(this.#agentPace) : null;
    const startedAt = Date.now();
    let jobId = "";

    const work = async ({ line, signal }: JobContext): Promise<JobOutcome> => {
      await mapLimit(
        items.map((item, index) => ({ item, index })),
        BULK_CONCURRENCY,
        async ({ item, index }) => {
          const attempt = () => this.#item(envId, operation, item, input.force === true, actor, signal);
          const { outcome, target, metadata } = await (pacer ? pacer.run(attempt) : attempt());
          results[index] = { ...item, status: outcome.status, reason: outcome.reason };
          line(`${item.name}: ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ""}`);
          const targetType = target?.type ?? TARGET_TYPE[operation.split(".")[0] as keyof typeof TARGET_TYPE];
          auditItem(
            this.#db,
            { action: operation, targetType, targetRef: target?.ref ?? item.id, envId, actor, bulk: jobId, metadata: { ...target?.metadata, ...metadata, name: item.name } },
            outcome,
            this.#now(),
          );
        },
      );
      if (signal.aborted) return { status: "interrupted", exitCode: null, error: "Rampart was shutting down" };
      const { failed } = countResults(results.filter((r) => r !== undefined));
      return failed ? { status: "failed", exitCode: null, error: `${failed} of ${items.length} failed` } : { status: "succeeded", exitCode: null };
    };

    const job = this.jobs.start({
      key: envId,
      kind: operation,
      scope: envId,
      label: operation,
      startedBy: actor.name,
      busyMessage: "Another bulk action is still running here. Wait for it to finish.",
      work,
      onFinished: (finished) => {
        const counts = countResults(results.filter((r) => r !== undefined));
        writeAudit(
          this.#db,
          {
            action: finishedAction(operation),
            userId: actor.id,
            targetType: "environment",
            targetRef: envId,
            envId,
            ip: actor.ip,
            metadata: {
              jobId: finished.id,
              status: finished.status,
              total: items.length,
              ...counts,
              error: finished.error,
              durationMs: Date.now() - startedAt,
              outcome: finished.status === "succeeded" ? "success" : "error",
            },
          },
          this.#now(),
        );
      },
    });
    jobId = job.id;
    this.#results.set(envId, { jobId, total: items.length, results });
    return this.#view(envId, job, false);
  }

  /** Still signed up, not blocked on 2FA, and still holding the permission here? */
  #mayStill(userId: string, operation: BulkOperation, envId: string): boolean {
    return this.#access.allowed(userId) && can(loadRoleAssignments(this.#db, userId), BULK_PERMISSION[operation], envId);
  }

  async #item(
    envId: string,
    operation: BulkOperation,
    item: BulkItem,
    force: boolean,
    actor: BulkActor,
    signal: AbortSignal,
  ): Promise<{ outcome: ItemOutcome; target?: Target; metadata?: Record<string, unknown> }> {
    if (signal.aborted) return { outcome: skipped("Rampart was shutting down", 503) };
    if (!this.#mayStill(actor.id, operation, envId)) return { outcome: skipped("You no longer have permission", 403) };
    let target: Target | undefined;
    try {
      target = await this.#target(envId, operation, item, force);
      if (target.name !== item.name) return { outcome: skipped(`Now called ${target.name}`), target };
      if (target.skip) return { outcome: skipped(target.skip), target };
      const { skip, metadata = {} } = await target.act();
      // `skip`: Docker had nothing to do, what was asked for is already so.
      return { outcome: skip ? skipped(skip, 200) : DONE, target, metadata };
    } catch (error) {
      return { outcome: outcomeOfError(error, operation), ...(target ? { target } : {}) };
    }
  }

  async #target(envId: string, operation: BulkOperation, item: BulkItem, force: boolean): Promise<Target> {
    switch (operation) {
      case "containers.start":
      case "containers.stop":
      case "containers.restart":
      case "containers.remove": {
        const c = await this.#containers.prepare(envId, item.id);
        const state = ((c.raw.State as { Status?: unknown } | undefined)?.Status ?? "created") as ContainerState;
        const base = { type: "container" as const, ref: c.id, name: c.name, skip: containerSkipReason(operation, { state, isSelf: c.isSelf, isAgent: c.agentOf !== null }, { force }) };
        if (operation === "containers.remove") {
          return {
            ...base,
            metadata: { image: c.image, force },
            act: async () => {
              await this.#containers.remove(c, { confirmName: c.name, force });
              return {};
            },
          };
        }
        const action = operation.slice("containers.".length) as Exclude<ContainerAction, "kill">;
        return {
          ...base,
          metadata: { image: c.image },
          act: async () => {
            const { changed } = await this.#containers.act(c, action, {});
            return { metadata: { changed }, ...(changed ? {} : { skip: action === "start" ? "Already running" : "Not running" }) };
          },
        };
      }
      case "images.remove": {
        const image = await this.#images.prepare(envId, item.id);
        const name = imageDisplayName(image);
        return {
          type: "image",
          ref: image.id,
          name,
          metadata: { tags: image.tags, force },
          skip: imageSkipReason(image, { force }),
          act: async () => ({ metadata: { ...(await this.#images.remove(envId, image, { confirmName: name, force })) } }),
        };
      }
      case "volumes.remove": {
        const volume = await this.#volumes.prepare(envId, item.id);
        return {
          type: "volume",
          ref: volume.name,
          name: volume.name,
          metadata: { project: volume.project },
          skip: volumeSkipReason(volume),
          act: async () => {
            await this.#volumes.remove(envId, volume, volume.name);
            return {};
          },
        };
      }
      case "networks.remove": {
        const network = await this.#networks.prepare(envId, item.id);
        return {
          type: "network",
          ref: network.id,
          name: network.name,
          metadata: { project: network.project },
          skip: networkSkipReason(network),
          act: async () => {
            await this.#networks.remove(envId, network, network.name);
            return {};
          },
        };
      }
    }
  }
}

/**
 * Bulk actions cut short by a crash or restart: started (audited) but never
 * finished. Their items have their own rows; this closes the action with what
 * those say. Returns how many.
 */
export function recordInterruptedBulk(db: Db, now: () => Date = () => new Date()): number {
  const actions = BULK_OPERATIONS.map(bulkAuditAction);
  const rows = db.$client
    .prepare(
      `SELECT s.action, s.user_id, s.env_id, s.created_at,
              json_extract(s.metadata, '$.jobId') AS job_id,
              json_extract(s.metadata, '$.count') AS total
         FROM audit_log s
        WHERE s.action IN (${actions.map(() => "?").join(", ")})
          AND s.outcome = 'success'
          AND json_extract(s.metadata, '$.jobId') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM audit_log e
             WHERE e.action = s.action || '_finished'
               AND json_extract(e.metadata, '$.jobId') = json_extract(s.metadata, '$.jobId'))`,
    )
    .all(...actions) as { action: string; user_id: string | null; env_id: string | null; created_at: number; job_id: string; total: number | null }[];
  const items = db.$client.prepare(
    `SELECT sum(json_extract(metadata, '$.skipped') = 1) AS skipped,
            sum(json_extract(metadata, '$.skipped') IS NULL AND outcome = 'success') AS done,
            sum(json_extract(metadata, '$.skipped') IS NULL AND outcome <> 'success') AS failed
       FROM audit_log WHERE action = ? AND json_extract(metadata, '$.bulk') = ?`,
  );
  for (const r of rows) {
    const counts = items.get(r.action.replace(".bulk_", "."), r.job_id) as Record<"done" | "skipped" | "failed", number | null>;
    writeAudit(
      db,
      {
        action: `${r.action}_finished`,
        userId: r.user_id,
        targetType: "environment",
        targetRef: r.env_id,
        envId: r.env_id,
        ip: null,
        metadata: {
          jobId: r.job_id,
          status: "interrupted",
          total: r.total,
          done: counts.done ?? 0,
          skipped: counts.skipped ?? 0,
          failed: counts.failed ?? 0,
          error: "Rampart restarted while it ran",
          durationMs: now().getTime() - r.created_at,
          outcome: "error",
        },
      },
      now(),
    );
  }
  return rows.length;
}
