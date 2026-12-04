import { type Db, sql } from "@bulkhead/db";
import type { Health } from "@bulkhead/shared";
import { Hono } from "hono";
import type { AppEnv } from "../../lib/context.ts";
import type { ChildSupervisor } from "../../lib/supervisor.ts";

/**
 * Docker's HEALTHCHECK target. 503 when the database fails, or when the UI
 * server this process supervises has been down longer than its grace period
 * (a crash loop): a restarting UI alone is still healthy.
 */
export function healthRoutes(deps: { db: Db; version: string; ui?: ChildSupervisor | null }) {
  return new Hono<AppEnv>().get("/", (c) => {
    let database: Health["checks"]["database"] = "ok";
    try {
      deps.db.get(sql`select 1`);
    } catch {
      database = "error";
    }
    const ui: Health["checks"]["ui"] = deps.ui ? deps.ui.state() : "external";
    const uiHealthy = deps.ui ? deps.ui.healthy() : true;
    const ok = database === "ok" && uiHealthy;
    const body: Health = {
      status: ok ? "ok" : "degraded",
      version: deps.version,
      checks: { database, ui },
    };
    return c.json(body, ok ? 200 : 503);
  });
}
