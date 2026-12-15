import type { ContainerAction } from "@rampart/shared";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../lib/context.ts";
import { rateLimit } from "../../lib/rate-limit.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { logDownloadQuerySchema } from "@rampart/shared";
import { auditAction, auditRead } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import {
  containerActionSchema,
  containerRefSchema,
  removeContainerSchema,
  revealEnvSchema,
} from "./schema.ts";
import type { ContainerService, PreparedContainer } from "./service.ts";

export interface ContainerRouteDeps {
  containers: ContainerService;
  /** Injected in tests. */
  revealLimit?: { max: number; windowMs: number; now?: () => number };
}

const ENV = { envParam: "envId" } as const;
const params = z.object({ envId: z.string().min(1), id: containerRefSchema });
const envParams = z.object({ envId: z.string().min(1) });

/** Name the target in the audit row as soon as we know it. */
function auditTarget(c: Context<AppEnv>, p: PreparedContainer, extra: Record<string, unknown> = {}) {
  annotateAudit(c, {
    targetType: "container",
    targetRef: p.id,
    envId: p.envId,
    metadata: { name: p.name, image: p.image, ...extra },
  });
}

/** Mounted at /api/environments/:envId/containers. Every check is per environment. */
export function containerRoutes(deps: ContainerRouteDeps) {
  const { containers } = deps;

  const lifecycle = (action: ContainerAction) =>
    [
      auditAction(`containers.${action}`),
      requirePermission("containers:operate", ENV),
      validate("param", params),
      validate("json", containerActionSchema),
      async (c: Context<AppEnv>) => {
        const { envId, id } = params.parse(c.req.param());
        const { force } = containerActionSchema.parse(await c.req.json().catch(() => ({})));
        const prepared = await containers.prepare(envId, id);
        auditTarget(c, prepared, force ? { force } : {});
        const { changed, disconnected } = await containers.act(prepared, action, { force });
        annotateAudit(c, { metadata: { changed, ...(prepared.agentOf ? { agent: true } : {}), ...(disconnected ? { disconnected } : {}) } });
        return c.json({ id: prepared.id, action, changed, ...(disconnected ? { disconnected } : {}) });
      },
    ] as const;

  return new Hono<AppEnv>()
    .get("/", requirePermission("containers:read", ENV), validate("param", envParams), async (c) => {
      const { envId } = c.req.valid("param");
      return c.json({ containers: await containers.list(envId) });
    })
    .get("/stats", requirePermission("containers:read", ENV), validate("param", envParams), async (c) => {
      const { envId } = c.req.valid("param");
      return c.json(await containers.statsList(envId));
    })
    .get("/:id", requirePermission("containers:read", ENV), validate("param", params), async (c) => {
      const { envId, id } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      return c.json({ container: containers.detail(await containers.prepare(envId, id)) });
    })
    .get("/:id/stats", requirePermission("containers:read", ENV), validate("param", params), async (c) => {
      const { envId, id } = c.req.valid("param");
      return c.json({ stats: await containers.stats(await containers.prepare(envId, id)) });
    })
    .get(
      "/:id/logs",
      auditRead("logs.downloaded"),
      requirePermission("containers:logs", ENV),
      validate("param", params),
      validate("query", logDownloadQuerySchema),
      async (c) => {
        const { envId, id } = c.req.valid("param");
        const query = c.req.valid("query");
        const prepared = await containers.prepare(envId, id);
        const { text, lines, truncated } = await containers.downloadLogs(prepared, query);
        auditTarget(c, prepared, { options: query, lines, truncated });
        const stamp = new Date().toISOString().replaceAll(":", "-").slice(0, 19);
        c.header("Content-Type", "text/plain; charset=utf-8");
        c.header("Content-Disposition", `attachment; filename="${prepared.name}-${stamp}.log"`);
        c.header("Cache-Control", "no-store");
        c.header("X-Rampart-Log-Truncated", String(truncated));
        return c.body(text);
      },
    )
    .post(
      "/:id/env/reveal",
      auditAction("containers.reveal_env"),
      requirePermission("containers:manage", ENV),
      rateLimit(deps.revealLimit ?? { max: 30, windowMs: 60_000 }),
      validate("param", params),
      validate("json", revealEnvSchema),
      async (c) => {
        const { envId, id } = c.req.valid("param");
        const { name } = c.req.valid("json");
        const prepared = await containers.prepare(envId, id);
        // The variable name is audited, never its value.
        auditTarget(c, prepared, { variable: name });
        const value = containers.revealEnv(prepared, name);
        c.header("Cache-Control", "no-store");
        c.header("Pragma", "no-cache");
        return c.json({ name, value });
      },
    )
    .post("/:id/start", ...lifecycle("start"))
    .post("/:id/stop", ...lifecycle("stop"))
    .post("/:id/restart", ...lifecycle("restart"))
    .post("/:id/kill", ...lifecycle("kill"))
    .delete(
      "/:id",
      auditAction("containers.remove"),
      requirePermission("containers:manage", ENV),
      validate("param", params),
      validate("json", removeContainerSchema),
      async (c) => {
        const { envId, id } = c.req.valid("param");
        const body = c.req.valid("json");
        const prepared = await containers.prepare(envId, id);
        auditTarget(c, prepared, { force: body.force === true, removeVolumes: body.removeVolumes === true, ...(prepared.agentOf ? { agent: true } : {}) });
        const { disconnected } = await containers.remove(prepared, body);
        if (disconnected) annotateAudit(c, { metadata: { disconnected } });
        return c.json({ removed: prepared.id, ...(disconnected ? { disconnected } : {}) });
      },
    );
}
