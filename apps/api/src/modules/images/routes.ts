import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../lib/context.ts";
import { rateLimit } from "../../lib/rate-limit.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import { imageIdSchema, imagePruneQuerySchema, pruneImagesSchema, pullImageSchema, removeImageSchema } from "./schema.ts";
import type { ImageService, ResourceActor } from "./service.ts";

export interface ImageRouteDeps {
  images: ImageService;
  /** Injected in tests. */
  pullLimit?: { max: number; windowMs: number; now?: () => number };
}

const ENV = { envParam: "envId" } as const;
const envParams = z.object({ envId: z.string().min(1) });
const params = z.object({ envId: z.string().min(1), id: imageIdSchema });

export function actorOf(c: Context<AppEnv>): ResourceActor {
  const user = c.get("user");
  return { id: user?.id ?? "", name: user?.name ?? null };
}

/** Prune results in the audit row: counts always, names capped. */
export function pruneAudit(result: { deleted: string[]; skipped: { name: string }[]; spaceReclaimed: number | null }) {
  return {
    deletedCount: result.deleted.length,
    deleted: result.deleted.slice(0, 100),
    skipped: result.skipped.slice(0, 100).map((s) => s.name),
    spaceReclaimed: result.spaceReclaimed,
  };
}

/** Mounted at /api/environments/:envId/images. */
export function imageRoutes(deps: ImageRouteDeps) {
  const { images } = deps;
  return new Hono<AppEnv>()
    .get("/", requirePermission("resources:read", ENV), validate("param", envParams), async (c) => {
      const { envId } = c.req.valid("param");
      return c.json({ images: await images.list(envId) });
    })
    .get("/pulls", requirePermission("images:pull", ENV), validate("param", envParams), (c) => {
      const { envId } = c.req.valid("param");
      return c.json({ pulls: images.pulls(envId) });
    })
    .post(
      "/pull",
      auditAction("images.pull"),
      requirePermission("images:pull", ENV),
      rateLimit(deps.pullLimit ?? { max: 30, windowMs: 60_000 }),
      validate("param", envParams),
      validate("json", pullImageSchema),
      (c) => {
        const { envId } = c.req.valid("param");
        const { ref } = c.req.valid("json");
        annotateAudit(c, { targetType: "image", targetRef: ref, envId, metadata: { ref } });
        const job = images.pull(envId, ref, actorOf(c));
        annotateAudit(c, { targetRef: job.ref, metadata: { ref: job.ref, jobId: job.id } });
        return c.json({ job }, 202);
      },
    )
    .get("/prune-preview", requirePermission("resources:manage", ENV), validate("param", envParams), validate("query", imagePruneQuerySchema), async (c) => {
      const { envId } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      return c.json({ preview: await images.prunePreview(envId, c.req.valid("query").mode) });
    })
    .post(
      "/prune",
      auditAction("images.prune"),
      requirePermission("resources:manage", ENV),
      validate("param", envParams),
      validate("json", pruneImagesSchema),
      async (c) => {
        const { envId } = c.req.valid("param");
        const { mode, confirmName } = c.req.valid("json");
        annotateAudit(c, { targetType: "environment", targetRef: envId, envId, metadata: { mode } });
        const result = await images.prune(envId, mode, confirmName);
        annotateAudit(c, { metadata: pruneAudit(result) });
        return c.json({ result });
      },
    )
    .get("/:id", requirePermission("resources:read", ENV), validate("param", params), async (c) => {
      const { envId, id } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      return c.json({ image: await images.detail(envId, id) });
    })
    .delete(
      "/:id",
      auditAction("images.remove"),
      requirePermission("resources:manage", ENV),
      validate("param", params),
      validate("json", removeImageSchema),
      async (c) => {
        const { envId, id } = c.req.valid("param");
        const body = c.req.valid("json");
        const image = await images.prepare(envId, id);
        annotateAudit(c, {
          targetType: "image",
          targetRef: image.id,
          envId,
          metadata: { name: image.tags[0] ?? image.shortId, tags: image.tags, force: body.force === true },
        });
        const result = await images.remove(envId, image, body);
        annotateAudit(c, { metadata: { untagged: result.untagged, deleted: result.deleted } });
        return c.json(result);
      },
    );
}
