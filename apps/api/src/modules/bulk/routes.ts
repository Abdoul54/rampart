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

  /** Start it, and write the row that says who asked for what (each item gets its own too). */
  function begin(c: Context<AppEnv>, operation: BulkOperation, input: BulkInput) {
    const envId = c.req.param("envId") ?? "";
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
  }
  const guard = (operation: BulkOperation) => [auditAction(bulkAuditAction(operation)), requirePermission(BULK_PERMISSION[operation], ENV)] as const;
  const params = validate("param", envParams);

  // Each route names its body's schema itself: the web client's types come from it.
  return new Hono<AppEnv>()
    .post("/containers/start", ...guard("containers.start"), params, validate("json", bulkContainersSchema), (c) => begin(c, "containers.start", c.req.valid("json")))
    .post("/containers/stop", ...guard("containers.stop"), params, validate("json", bulkContainersSchema), (c) => begin(c, "containers.stop", c.req.valid("json")))
    .post("/containers/restart", ...guard("containers.restart"), params, validate("json", bulkContainersSchema), (c) => begin(c, "containers.restart", c.req.valid("json")))
    .post("/containers/remove", ...guard("containers.remove"), params, validate("json", bulkRemoveContainersSchema), (c) => begin(c, "containers.remove", c.req.valid("json")))
    .post("/images/remove", ...guard("images.remove"), params, validate("json", bulkRemoveImagesSchema), (c) => begin(c, "images.remove", c.req.valid("json")))
    .post("/volumes/remove", ...guard("volumes.remove"), params, validate("json", bulkRemoveVolumesSchema), (c) => begin(c, "volumes.remove", c.req.valid("json")))
    .post("/networks/remove", ...guard("networks.remove"), params, validate("json", bulkRemoveNetworksSchema), (c) => begin(c, "networks.remove", c.req.valid("json")))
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
