import type { Db } from "@rampart/db";
import {
  type ImageDetail,
  type JobInfo,
  imageDisplayName,
  type ImagePruneMode,
  type ImagePullJob,
  type ImageSummary,
  parseImageRef,
  type PrunePreview,
  type PruneResult,
} from "@rampart/shared";
import { callDocker, dockerMessage } from "../../lib/docker-call.ts";
import { errors } from "../../lib/errors.ts";
import type { JobOutcome, JobRunner } from "../../lib/jobs.ts";
import { writeAudit } from "../audit/service.ts";
import { type ResourceUsage, resourceUsage } from "../containers/usage.ts";
import { DOCKER_ACTION_TIMEOUT_MS, type DockerClient, type DockerClients, withTimeout } from "../environments/docker.ts";
import type { EnvironmentService } from "../environments/service.ts";
import { PullProgress, pullErrorMessage, toImageDetail, toImageSummary } from "./schema.ts";

type Json = Record<string, unknown>;

/** Longest a pull may take. */
export const PULL_TIMEOUT_MS = 30 * 60_000;
/** Prunes walk every image; big hosts can take a while. */
export const PRUNE_TIMEOUT_MS = 5 * 60_000;

const NOT_FOUND = "Image not found";

export interface ResourceActor {
  id: string;
  name: string | null;
}

export type PullJobs = JobRunner<"pull">;

/**
 * Images, live from Docker. Pulls run as background jobs (one per env and
 * reference); remove and prune are refused for Rampart's own image.
 */
export class ImageService {
  readonly #db: Db;
  readonly #environments: EnvironmentService;
  readonly #clients: DockerClients;
  readonly #selfId: string | null;
  readonly jobs: PullJobs;
  /** After a successful pull (the scanner queues the image first). */
  onPulled: (envId: string, imageId: string, ref: string, actor: { id: string }) => void = () => {};

  constructor(deps: { db: Db; environments: EnvironmentService; clients: DockerClients; jobs: PullJobs; selfContainerId: string | null }) {
    this.#db = deps.db;
    this.#environments = deps.environments;
    this.#clients = deps.clients;
    this.jobs = deps.jobs;
    this.#selfId = deps.selfContainerId;
  }

  #client(envId: string): DockerClient {
    return this.#clients.get(this.#environments.require(envId));
  }

  async #usage(client: DockerClient): Promise<ResourceUsage> {
    return resourceUsage(await callDocker(() => client.listContainers({ all: true })), this.#selfId);
  }

  async list(envId: string): Promise<ImageSummary[]> {
    const client = this.#client(envId);
    const [raw, usage] = await Promise.all([callDocker(() => client.listImages({ all: false, digests: true })), this.#usage(client)]);
    return raw
      .map((img) => {
        const id = String(img.Id ?? "");
        return toImageSummary(img, usage.images.get(id) ?? [], usage.self.images.has(id));
      })
      .sort((a, b) => imageDisplayName(a).localeCompare(imageDisplayName(b)));
  }

  async #inspect(client: DockerClient, id: string): Promise<{ raw: Json; usage: ResourceUsage; summary: ImageSummary }> {
    const [raw, usage] = await Promise.all([callDocker(() => client.getImage(id).inspect(), { notFound: NOT_FOUND }), this.#usage(client)]);
    const imageId = String(raw.Id ?? "");
    return { raw, usage, summary: toImageSummary(raw, usage.images.get(imageId) ?? [], usage.self.images.has(imageId)) };
  }

  async detail(envId: string, id: string): Promise<ImageDetail> {
    const client = this.#client(envId);
    const { raw, usage, summary } = await this.#inspect(client, id);
    const history = await callDocker(() => client.getImage(summary.id).history(), { notFound: NOT_FOUND }).catch(() => []);
    return toImageDetail(raw, history, usage.images.get(summary.id) ?? [], summary.isSelf);
  }

  /** Look up for the audit row before acting. */
  async prepare(envId: string, id: string): Promise<ImageSummary> {
    return (await this.#inspect(this.#client(envId), id)).summary;
  }

  async remove(envId: string, image: ImageSummary, opts: { confirmName: string; force?: boolean | undefined }) {
    if (opts.confirmName !== imageDisplayName(image)) throw errors.badRequest("Type the image name exactly to confirm");
    if (image.isSelf) throw errors.conflict("This image runs Rampart itself and can't be removed from here");
    this.#environments.requireWritable(envId);
    const client = this.#client(envId);
    const result = await callDocker(() => client.getImage(image.id).remove({ force: opts.force === true, noprune: false }), {
      ms: DOCKER_ACTION_TIMEOUT_MS,
      notFound: NOT_FOUND,
    });
    const items = (Array.isArray(result) ? result : []) as Json[];
    return {
      untagged: items.map((r) => r.Untagged).filter((v): v is string => typeof v === "string"),
      deleted: items.map((r) => r.Deleted).filter((v): v is string => typeof v === "string"),
    };
  }

  async #candidates(client: DockerClient, mode: ImagePruneMode): Promise<ImageSummary[]> {
    const [raw, usage] = await Promise.all([callDocker(() => client.listImages({ all: false, digests: true })), this.#usage(client)]);
    return raw
      .map((img) => {
        const id = String(img.Id ?? "");
        return toImageSummary(img, usage.images.get(id) ?? [], usage.self.images.has(id));
      })
      .filter((img) => img.containers === 0 && !img.isSelf && (mode === "unused" || img.dangling));
  }

  /** What a prune would remove right now. Sizes overlap (shared layers), so the total is an upper bound. */
  async prunePreview(envId: string, mode: ImagePruneMode): Promise<PrunePreview> {
    const items = await this.#candidates(this.#client(envId), mode);
    return {
      items: items.map((i) => ({ id: i.id, name: imageDisplayName(i), size: i.size })),
      totalBytes: items.reduce((sum, i) => sum + i.size, 0),
    };
  }

  /** Docker's own prune (it handles multi-tag and parent images); confirmed with the environment's name. */
  async prune(envId: string, mode: ImagePruneMode, confirmName: string): Promise<PruneResult> {
    const env = this.#environments.requireWritable(envId);
    if (confirmName !== env.name) throw errors.badRequest("Type the environment name exactly to confirm");
    const client = this.#client(envId);
    const result = await callDocker(() => client.pruneImages({ filters: { dangling: [mode === "dangling" ? "true" : "false"] } }), {
      ms: PRUNE_TIMEOUT_MS,
    });
    const items = (Array.isArray(result.ImagesDeleted) ? result.ImagesDeleted : []) as Json[];
    return {
      deleted: items.map((r) => r.Deleted).filter((v): v is string => typeof v === "string"),
      spaceReclaimed: typeof result.SpaceReclaimed === "number" ? result.SpaceReclaimed : null,
      skipped: [],
    };
  }

  pulls(envId: string): ImagePullJob[] {
    return this.jobs.list(envId).map(({ job, label }) => ({ ...job, ref: label }));
  }

  /** Start a pull. 409 if the same reference is already being pulled in this environment. */
  pull(envId: string, input: string, actor: ResourceActor): ImagePullJob {
    const ref = parseImageRef(input);
    if (!ref) throw errors.badRequest("Not a valid image reference");
    this.#environments.requireWritable(envId);
    const client = this.#client(envId);
    const started = Date.now();
    let digest: string | null = null;
    let imageId: string | null = null;

    const work = async ({ line, signal }: { line: (t: string) => void; signal: AbortSignal }): Promise<JobOutcome> => {
      line(`$ docker pull ${ref.display}`);
      if (ref.implicitLatest) line("No tag given: pulling :latest");
      const progress = new PullProgress(line);
      let stream: NodeJS.ReadableStream;
      try {
        stream = await withTimeout(client.createImage({ fromImage: ref.repository, tag: ref.tag, abortSignal: signal }), 60_000);
      } catch (error) {
        const message = pullErrorMessage(dockerMessage(error));
        line(`error: ${message}`);
        return { status: "failed", exitCode: null, error: message };
      }
      const outcome = await new Promise<JobOutcome>((resolve) => {
        let rest = "";
        let done = false;
        const finish = (o: JobOutcome) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(o);
        };
        const timer = setTimeout(() => {
          (stream as unknown as { destroy?: () => void }).destroy?.();
          finish({ status: "failed", exitCode: null, error: "Timed out" });
        }, PULL_TIMEOUT_MS);
        const parse = (text: string) => {
          if (!text.trim()) return;
          try {
            progress.event(JSON.parse(text) as Json);
          } catch {
            line(text.slice(0, 2000));
          }
        };
        stream.on("data", (chunk: Buffer | string) => {
          const parts = (rest + chunk.toString()).split("\n");
          rest = parts.pop() ?? "";
          for (const p of parts) parse(p);
        });
        stream.on("end", () => {
          parse(rest);
          finish(
            progress.error
              ? { status: "failed", exitCode: null, error: pullErrorMessage(progress.error) }
              : { status: "succeeded", exitCode: 0 },
          );
        });
        stream.on("error", (error: Error) =>
          finish({ status: "failed", exitCode: null, error: signal.aborted ? "Stopped: Rampart is shutting down" : error.message.slice(0, 300) }),
        );
      });
      if (outcome.status === "succeeded") {
        digest = progress.digest;
        const inspected = await callDocker(() => client.getImage(ref.display).inspect()).catch(() => null);
        if (inspected) {
          imageId = typeof inspected.Id === "string" ? inspected.Id : null;
          line(`Image ${String(inspected.Id ?? "").slice(0, 19)}`);
        }
      }
      return outcome;
    };

    const onFinished = (job: JobInfo<"pull">) => {
      writeAudit(this.#db, {
        action: "images.pull_finished",
        userId: actor.id,
        targetType: "image",
        targetRef: imageId ?? ref.display,
        envId,
        ip: null,
        metadata: {
          jobId: job.id,
          ref: ref.display,
          status: job.status,
          error: job.error,
          digest,
          imageId,
          durationMs: Date.now() - started,
          outcome: job.status === "succeeded" ? "success" : "error",
        },
      });
      if (job.status === "succeeded" && imageId) {
        try {
          this.onPulled(envId, imageId, ref.display, { id: actor.id });
        } catch {
          // Scanning is best effort here: the daily sweep catches it.
        }
      }
    };

    const job = this.jobs.start({
      key: `${envId}:${ref.display}`,
      kind: "pull",
      scope: envId,
      label: ref.display,
      startedBy: actor.name,
      busyMessage: `${ref.display} is already being pulled`,
      work,
      onFinished,
    });
    return { ...job, ref: ref.display };
  }
}

/** Pulls cut short by a crash or restart: started (audited) but never finished. */
export function recordInterruptedPulls(db: Db, now: () => Date = () => new Date()): number {
  const rows = db.$client
    .prepare(
      `SELECT s.user_id, s.env_id, s.created_at,
              json_extract(s.metadata, '$.jobId') AS job_id,
              json_extract(s.metadata, '$.ref') AS ref
         FROM audit_log s
        WHERE s.action = 'images.pull'
          AND s.outcome = 'success'
          AND json_extract(s.metadata, '$.jobId') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM audit_log e
             WHERE e.action = 'images.pull_finished'
               AND json_extract(e.metadata, '$.jobId') = json_extract(s.metadata, '$.jobId'))`,
    )
    .all() as { user_id: string | null; env_id: string | null; created_at: number; job_id: string; ref: string | null }[];
  for (const r of rows) {
    writeAudit(db, {
      action: "images.pull_finished",
      userId: r.user_id,
      targetType: "image",
      targetRef: r.ref,
      envId: r.env_id,
      ip: null,
      metadata: {
        jobId: r.job_id,
        ref: r.ref,
        status: "interrupted",
        error: "Rampart restarted while it ran",
        digest: null,
        imageId: null,
        durationMs: now().getTime() - r.created_at,
        outcome: "error",
      },
    });
  }
  return rows.length;
}
