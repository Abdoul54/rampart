import { type Settings, updateSettingsSchema } from "@rampart/shared";
import { Hono } from "hono";
import type { AppEnv } from "../../lib/context.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import type { SettingsService } from "./service.ts";

/** The keys this route manages (notifications.* have their own route, under notifications:manage). */
function publicSettings(all: Settings) {
  return { "security.require_2fa_admins": all["security.require_2fa_admins"] };
}

/** Instance settings: read with users:read, changed with users:manage (admins). */
export function settingsRoutes(deps: { settings: SettingsService }) {
  return new Hono<AppEnv>()
    .get("/", requirePermission("users:read"), (c) => c.json({ settings: publicSettings(deps.settings.all()) }))
    .patch("/", auditAction("settings.update"), requirePermission("users:manage"), validate("json", updateSettingsSchema), (c) => {
      const patch = c.req.valid("json");
      const before = deps.settings.all();
      const changed = deps.settings.update(patch, c.get("user")?.id ?? null);
      annotateAudit(c, {
        targetType: "settings",
        metadata: { changed: Object.fromEntries(changed.map((k) => [k, { from: before[k], to: (patch as Partial<typeof before>)[k] }])) },
      });
      return c.json({ settings: publicSettings(deps.settings.all()) });
    });
}
