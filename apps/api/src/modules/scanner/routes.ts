import { randomUUID } from "node:crypto";
import { acceptVulnSchema, cancelScansSchema, scanImageIdSchema, vulnIdSchema, vulnQuerySchema } from "@rampart/shared";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../lib/context.ts";
import { rateLimit } from "../../lib/rate-limit.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import type { ScannerService } from "./service.ts";

export interface ScannerRouteDeps {
  scanner: ScannerService;
  /** Injected in tests. */
  scanLimit?: { max: number; windowMs: number; now?: () => number };
}

const ENV = { envParam: "envId" } as const;
const envParams = z.object({ envId: z.string().min(1) });
const imageParams = z.object({ envId: z.string().min(1), imageId: scanImageIdSchema });
const cveParams = z.object({ envId: z.string().min(1), cveId: vulnIdSchema });
const acceptanceParams = z.object({ envId: z.string().min(1), id: z.string().uuid() });

const actorOf = (c: { get: (k: "user") => { id: string } | null | undefined }) => ({ id: c.get("user")?.id ?? "" });

/** Mounted at /api/environments/:envId/vulnerabilities. */
export function vulnerabilityRoutes(deps: ScannerRouteDeps) {
  const { scanner } = deps;
  return new Hono<AppEnv>()
    .get("/", requirePermission("scans:read", ENV), validate("param", envParams), async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json(await scanner.list(c.req.valid("param").envId));
    })
    .get("/summary", requirePermission("scans:read", ENV), validate("param", envParams), async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json(await scanner.summary(c.req.valid("param").envId));
    })
    // From the database alone: an agent's scans wait exactly when its host can't be asked.
    .get("/waiting", requirePermission("scans:read", ENV), validate("param", envParams), (c) => {
      c.header("Cache-Control", "no-store");
      return c.json({ scans: scanner.waiting(c.req.valid("param").envId) });
    })
    .post(
      "/waiting/cancel",
      auditAction("scans.bulk_cancel"),
      requirePermission("scans:run", ENV),
      validate("param", envParams),
      validate("json", cancelScansSchema),
      (c) => {
        const { envId } = c.req.valid("param");
        const { imageIds } = c.req.valid("json");
        const bulk = randomUUID();
        annotateAudit(c, { targetType: "environment", targetRef: envId, envId, metadata: { bulk, total: imageIds.length } });
        const user = c.get("user");
        const result = scanner.cancelWaiting(envId, imageIds, { id: user?.id ?? "", name: user?.name ?? null, ip: c.get("clientIp") }, bulk);
        annotateAudit(c, { metadata: result.counts });
        return c.json({ result });
      },
    )
    .get("/images/:imageId", requirePermission("scans:read", ENV), validate("param", imageParams), async (c) => {
      const { envId, imageId } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      return c.json({ image: await scanner.image(envId, imageId) });
    })
    .get("/images/:imageId/cves", requirePermission("scans:read", ENV), validate("param", imageParams), validate("query", vulnQuerySchema), async (c) => {
      const { envId, imageId } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      return c.json(await scanner.vulnerabilities(envId, imageId, c.req.valid("query")));
    })
    .get("/images/:imageId/secrets", requirePermission("scans:read", ENV), validate("param", imageParams), async (c) => {
      const { envId, imageId } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      return c.json({ secrets: await scanner.secrets(envId, imageId) });
    })
    .post(
      "/images/:imageId/scan",
      auditAction("scans.scan"),
      requirePermission("scans:run", ENV),
      rateLimit({ ...(deps.scanLimit ?? { max: 30, windowMs: 60_000 }), key: (c) => `scan:${c.get("user")?.id ?? ""}` }),
      validate("param", imageParams),
      (c) => {
        const { envId, imageId } = c.req.valid("param");
        annotateAudit(c, { targetType: "image", targetRef: imageId, envId });
        const { scan, outcome } = scanner.request(envId, imageId, "manual", { actor: actorOf(c), force: true });
        annotateAudit(c, { metadata: { scanId: scan.id, outcome, ref: scan.imageRef } });
        return c.json({ scan: scanner.scanView(scan), outcome }, outcome === "queued" ? 202 : 200);
      },
    )
    .get("/cves/:cveId", requirePermission("scans:read", ENV), validate("param", cveParams), async (c) => {
      const { envId, cveId } = c.req.valid("param");
      c.header("Cache-Control", "no-store");
      return c.json({ cveId, images: await scanner.cveHits(envId, cveId) });
    })
    .get("/acceptances", requirePermission("scans:read", ENV), validate("param", envParams), (c) => {
      c.header("Cache-Control", "no-store");
      return c.json({ acceptances: scanner.acceptances(c.req.valid("param").envId) });
    })
    .post(
      "/acceptances",
      auditAction("scans.accept"),
      requirePermission("scans:accept", ENV),
      validate("param", envParams),
      validate("json", acceptVulnSchema),
      async (c) => {
        const { envId } = c.req.valid("param");
        const input = c.req.valid("json");
        annotateAudit(c, {
          targetType: "cve",
          targetRef: `${input.repository} ${input.cveId}`,
          envId,
          metadata: { repository: input.repository, cveId: input.cveId, days: input.days, reason: input.reason },
        });
        const { acceptance, previous } = await scanner.accept(envId, input, actorOf(c));
        annotateAudit(c, { metadata: { acceptanceId: acceptance.id, acceptedUntil: acceptance.acceptedUntil, extended: previous?.id ?? null } });
        return c.json({ acceptance }, 201);
      },
    )
    .post(
      "/acceptances/:id/revoke",
      auditAction("scans.revoke"),
      requirePermission("scans:accept", ENV),
      validate("param", acceptanceParams),
      (c) => {
        const { envId, id } = c.req.valid("param");
        annotateAudit(c, { targetType: "cve", targetRef: id, envId });
        const acceptance = scanner.revoke(envId, id, actorOf(c));
        annotateAudit(c, { targetRef: `${acceptance.repository} ${acceptance.cveId}`, metadata: { acceptanceId: id, repository: acceptance.repository, cveId: acceptance.cveId } });
        return c.json({ acceptance });
      },
    );
}

/** Mounted at /api/scanner: Trivy, its databases and the queue. */
export function scannerRoutes(deps: ScannerRouteDeps) {
  const { scanner } = deps;
  return new Hono<AppEnv>()
    .get("/status", requirePermission("scans:read"), async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json({ scanner: await scanner.status() });
    })
    .post(
      "/db/update",
      auditAction("scanner.db_update"),
      requirePermission("scans:run"),
      rateLimit({ max: 2, windowMs: 60_000, key: () => "scanner:db" }),
      async (c) => {
        annotateAudit(c, { targetType: "scanner", targetRef: "trivy-db" });
        await scanner.updateDb({ manual: true });
        const status = await scanner.status();
        annotateAudit(c, { metadata: { updatedAt: status.db.updatedAt, javaUpdatedAt: status.javaDb.updatedAt } });
        // Images scanned on the previous DB are rescanned by the sweep.
        void scanner.sweep().catch(() => {});
        return c.json({ scanner: status });
      },
    );
}
