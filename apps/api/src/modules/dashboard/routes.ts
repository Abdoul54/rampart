import { trendQuerySchema } from "@bulkhead/shared";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../lib/context.ts";
import { requireAuth, requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import type { DashboardService } from "./service.ts";
import type { SnapshotService } from "./snapshots.ts";

const ENV = { envParam: "envId" } as const;
const envParams = z.object({ envId: z.string().min(1) });

/** Mounted at /api/fleet. Any signed-in user; rows only for environments they can read. */
export function fleetRoutes(deps: { dashboard: DashboardService }) {
  return new Hono<AppEnv>().get("/", requireAuth(), async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ environments: await deps.dashboard.fleet(c.get("roles")) });
  });
}

/** Mounted at /api/environments/:envId/dashboard. */
export function environmentDashboardRoutes(deps: { dashboard: DashboardService; snapshots: SnapshotService }) {
  return new Hono<AppEnv>()
    .get("/trend", requirePermission("posture:read", ENV), validate("param", envParams), validate("query", trendQuerySchema), (c) => {
      const { envId } = c.req.valid("param");
      deps.dashboard.requireEnvironment(envId);
      return c.json({ trend: deps.snapshots.trend(envId, c.req.valid("query").days) });
    })
    // Each part is filtered by its own permission (posture, scans, stacks, containers).
    .get("/changes", requirePermission("environments:read", ENV), validate("param", envParams), async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json({ changes: await deps.dashboard.changes(c.req.valid("param").envId, c.get("roles")) });
    });
}

/** Mounted at /api/me/onboarding: the signed-in user's first-run checklist. */
export function onboardingRoutes(deps: { dashboard: DashboardService }) {
  const userId = (c: Context<AppEnv>) => c.get("user")?.id ?? "";
  return new Hono<AppEnv>()
    .get("/", requireAuth(), (c) => c.json({ onboarding: deps.dashboard.onboarding(userId(c), c.get("roles")) }))
    .post("/posture-viewed", auditAction("onboarding.posture_viewed"), requireAuth(), (c) => {
      deps.dashboard.markPostureViewed(userId(c));
      return c.json({ onboarding: deps.dashboard.onboarding(userId(c), c.get("roles")) });
    })
    .post("/dismiss", auditAction("onboarding.dismiss"), requireAuth(), (c) => {
      deps.dashboard.dismiss(userId(c));
      return c.json({ onboarding: deps.dashboard.onboarding(userId(c), c.get("roles")) });
    });
}
