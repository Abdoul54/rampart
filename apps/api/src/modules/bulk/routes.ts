import {
  BULK_PERMISSION,
  type BulkInput,
  type BulkOperation,
  bulkContainersSchema,
  bulkRemoveContainersSchema,
  bulkRemoveImagesSchema,
  bulkRemoveNetworksSchema,
  bulkRemoveVolumesSchema,
} from "@rampart/shared";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../lib/context.ts";
import { errors } from "../../lib/errors.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import { bulkAuditAction, type BulkService } from "./service.ts";

const ENV = { envParam: "envId" } as const;
const envParams = z.object({ envId: z.string().min(1) });
const jobParams = z.object({ envId: z.string().min(1), jobId: z.string().uuid() });

/** Names kept in the row that starts a bulk action (each item gets its own row too). */
const AUDITED_NAMES = 100;

/**
 * Mounted at /api/environments/:envId/bulk. Starting one answers 202 with the
 * job; it's followed by reading it (the counts, or each item's result).
 */
export function bulkRoutes(deps: { bulk: BulkService }) {
  const { bulk } = deps;

  const start = <S extends z.ZodType<BulkInput>>(operation: BulkOperation, schema: S) =>
    [
      auditAction(bulkAuditAction(operation)),
      requirePermission(BULK_PERMISSION[operation], ENV),
      validate("param", envParams),
      validate("json", schema),
      (c: Context<AppEnv>) => {
        const envId = c.req.param("envId") ?? "";
        const input = c.req.valid("json" as never) as BulkInput;
        annotateAudit(c, {
          targetType: "environment",
          targetRef: envId,
          envId,
          metadata: { count: input.items.length, items: input.items.slice(0, AUDITED_NAMES).map((i) => i.name), ...(input.force ? { force: true } : {}) },
        });
        const user = c.get("user");
        const job = bulk.start(envId, operation, input, { id: user?.id ?? "", name: user?.name ?? null, ip: c.get("clientIp") });
        annotateAudit(c, { metadata: { jobId: job.id } });
        return c.json({ job }, 202);
      },
    ] as const;

  return new Hono<AppEnv>()
    .post("/containers/start", ...start("containers.start", bulkContainersSchema))
    .post("/containers/stop", ...start("containers.stop", bulkContainersSchema))
    .post("/containers/restart", ...start("containers.restart", bulkContainersSchema))
    .post("/containers/remove", ...start("containers.remove", bulkRemoveContainersSchema))
    .post("/images/remove", ...start("images.remove", bulkRemoveImagesSchema))
    .post("/volumes/remove", ...start("volumes.remove", bulkRemoveVolumesSchema))
    .post("/networks/remove", ...start("networks.remove", bulkRemoveNetworksSchema))
    // Every role that reads containers reads images, volumes and networks too.
    .get("/", requirePermission("containers:read", ENV), validate("param", envParams), (c) => {
      c.header("Cache-Control", "no-store");
      return c.json({ job: bulk.latest(c.req.valid("param").envId) });
    })
    .get("/:jobId", requirePermission("containers:read", ENV), validate("param", jobParams), (c) => {
      const { envId, jobId } = c.req.valid("param");
      const job = bulk.job(envId, jobId);
      if (!job) throw errors.notFound("This bulk action's results are no longer kept");
      c.header("Cache-Control", "no-store");
      return c.json({ job });
    });
}
