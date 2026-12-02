import { can, pruneVolumesSchema, removeResourceSchema, volumeNameSchema, volumePruneQuerySchema } from "@bulkhead/shared";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../lib/context.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import { pruneAudit } from "../images/routes.ts";
import type { VolumeService } from "./service.ts";

const ENV = { envParam: "envId" } as const;
const envParams = z.object({ envId: z.string().min(1) });
const params = z.object({ envId: z.string().min(1), name: volumeNameSchema });

/** Mounted at /api/environments/:envId/volumes. */
export function volumeRoutes(deps: { volumes: VolumeService }) {
  const { volumes } = deps;
  return new Hono<AppEnv>()
    .get("/", requirePermission("resources:read", ENV), validate("param", envParams), async (c) => {
      const { envId } = c.req.valid("param");
      return c.json({ volumes: await volumes.list(envId) });
    })
    .get("/sizes", requirePermission("resources:read", ENV), validate("param", envParams), async (c) => {
      const { envId } = c.req.valid("param");
      return c.json({ sizes: await volumes.sizes(envId) });
    })
    .get("/prune-preview", requirePermission("resources:manage", ENV), validate("param", envParams), validate("query", volumePruneQuerySchema), async (c) => {
      const { envId } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      return c.json({ preview: await volumes.prunePreview(envId, c.req.valid("query").includeNamed) });
    })
    .post(
      "/prune",
      auditAction("volumes.prune"),
      requirePermission("resources:manage", ENV),
      validate("param", envParams),
      validate("json", pruneVolumesSchema),
      async (c) => {
        const { envId } = c.req.valid("param");
        const { includeNamed, confirmName } = c.req.valid("json");
        annotateAudit(c, { targetType: "environment", targetRef: envId, envId, metadata: { includeNamed } });
        const result = await volumes.prune(envId, includeNamed, confirmName);
        annotateAudit(c, { metadata: pruneAudit(result) });
        return c.json({ result });
      },
    )
    .get("/:name", requirePermission("resources:read", ENV), validate("param", params), async (c) => {
      const { envId, name } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      // The host path is for admins only.
      const showMountpoint = can(c.get("roles"), "resources:manage", envId);
      return c.json({ volume: await volumes.detail(envId, name, { showMountpoint }) });
    })
    .delete(
      "/:name",
      auditAction("volumes.remove"),
      requirePermission("resources:manage", ENV),
      validate("param", params),
      validate("json", removeResourceSchema),
      async (c) => {
        const { envId, name } = c.req.valid("param");
        const volume = await volumes.prepare(envId, name);
        annotateAudit(c, { targetType: "volume", targetRef: volume.name, envId, metadata: { name: volume.name, project: volume.project } });
        await volumes.remove(envId, volume, c.req.valid("json").confirmName);
        return c.json({ removed: volume.name });
      },
    );
}
