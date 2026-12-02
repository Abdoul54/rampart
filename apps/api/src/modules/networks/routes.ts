import { networkRefSchema, pruneNetworksSchema, removeResourceSchema } from "@bulkhead/shared";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../lib/context.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import { pruneAudit } from "../images/routes.ts";
import type { NetworkService } from "./service.ts";

const ENV = { envParam: "envId" } as const;
const envParams = z.object({ envId: z.string().min(1) });
const params = z.object({ envId: z.string().min(1), id: networkRefSchema });

/** Mounted at /api/environments/:envId/networks. */
export function networkRoutes(deps: { networks: NetworkService }) {
  const { networks } = deps;
  return new Hono<AppEnv>()
    .get("/", requirePermission("resources:read", ENV), validate("param", envParams), async (c) => {
      const { envId } = c.req.valid("param");
      return c.json({ networks: await networks.list(envId) });
    })
    .get("/prune-preview", requirePermission("resources:manage", ENV), validate("param", envParams), async (c) => {
      const { envId } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      return c.json({ preview: await networks.prunePreview(envId) });
    })
    .post(
      "/prune",
      auditAction("networks.prune"),
      requirePermission("resources:manage", ENV),
      validate("param", envParams),
      validate("json", pruneNetworksSchema),
      async (c) => {
        const { envId } = c.req.valid("param");
        annotateAudit(c, { targetType: "environment", targetRef: envId, envId });
        const result = await networks.prune(envId, c.req.valid("json").confirmName);
        annotateAudit(c, { metadata: pruneAudit(result) });
        return c.json({ result });
      },
    )
    .get("/:id", requirePermission("resources:read", ENV), validate("param", params), async (c) => {
      const { envId, id } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      return c.json({ network: await networks.detail(envId, id) });
    })
    .delete(
      "/:id",
      auditAction("networks.remove"),
      requirePermission("resources:manage", ENV),
      validate("param", params),
      validate("json", removeResourceSchema),
      async (c) => {
        const { envId, id } = c.req.valid("param");
        const network = await networks.prepare(envId, id);
        annotateAudit(c, { targetType: "network", targetRef: network.id, envId, metadata: { name: network.name, project: network.project } });
        await networks.remove(envId, network, c.req.valid("json").confirmName);
        return c.json({ removed: network.id });
      },
    );
}
