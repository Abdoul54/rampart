import { updateSettingsSchema } from "@bulkhead/shared";
import { Hono } from "hono";
import type { AppEnv } from "../../lib/context.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import type { SettingsService } from "./service.ts";

/** Instance settings: read with users:read, changed with users:manage (admins). */
export function settingsRoutes(deps: { settings: SettingsService }) {
  return new Hono<AppEnv>()
    .get("/", requirePermission("users:read"), (c) => c.json({ settings: deps.settings.all() }))
    .patch("/", auditAction("settings.update"), requirePermission("users:manage"), validate("json", updateSettingsSchema), (c) => {
      const patch = c.req.valid("json");
      const before = deps.settings.all();
      const changed = deps.settings.update(patch, c.get("user")?.id ?? null);
      annotateAudit(c, {
        targetType: "settings",
        metadata: { changed: Object.fromEntries(changed.map((k) => [k, { from: before[k], to: patch[k] }])) },
      });
      return c.json({ settings: deps.settings.all() });
    });
}
