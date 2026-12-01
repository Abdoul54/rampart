import { type Db, sql } from "@bulkhead/db";
import type { Health } from "@bulkhead/shared";
import { Hono } from "hono";
import type { AppEnv } from "../../lib/context.ts";

export function healthRoutes(deps: { db: Db; version: string }) {
  return new Hono<AppEnv>().get("/", (c) => {
    let database: Health["checks"]["database"] = "ok";
    try {
      deps.db.get(sql`select 1`);
    } catch {
      database = "error";
    }
    const body: Health = {
      status: database === "ok" ? "ok" : "degraded",
      version: deps.version,
      checks: { database },
    };
    return c.json(body, database === "ok" ? 200 : 503);
  });
}
