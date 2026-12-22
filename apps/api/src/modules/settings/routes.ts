import { DEPRECATED_REQUIRE_2FA_ADMINS, type Require2fa, type Settings, updateSettingsSchema } from "@rampart/shared";
import { Hono } from "hono";
import type { AppEnv } from "../../lib/context.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import type { SettingsService } from "./service.ts";

/** The keys this route manages (notifications.* have their own route, under notifications:manage). */
function publicSettings(all: Settings) {
  return { "security.require_2fa": all["security.require_2fa"] };
}

/**
 * The pre-0.8 `security.require_2fa_admins` as the setting that replaced it.
 * It only knew admins, so `true` asks for at least that: it raises "off" and
 * never narrows "everyone". Remove in 0.9.0.
 */
function fromDeprecated(requireForAdmins: boolean, now: Require2fa): { "security.require_2fa": Require2fa } {
  const value: Require2fa = !requireForAdmins ? "off" : now === "off" ? "admins" : now;
  console.warn(
    `[settings] PATCH /api/settings was sent ${DEPRECATED_REQUIRE_2FA_ADMINS}, which is deprecated and will be refused from 0.9.0. Send {"security.require_2fa": "${value}"} instead.`,
  );
  return { "security.require_2fa": value };
}

/** Instance settings: read with users:read, changed with users:manage (admins). */
export function settingsRoutes(deps: { settings: SettingsService }) {
  return new Hono<AppEnv>()
    .get("/", requirePermission("users:read"), (c) => c.json({ settings: publicSettings(deps.settings.all()) }))
    .patch("/", auditAction("settings.update"), requirePermission("users:manage"), validate("json", updateSettingsSchema), (c) => {
      const { [DEPRECATED_REQUIRE_2FA_ADMINS]: old, ...current } = c.req.valid("json");
      const before = deps.settings.all();
      const patch: Partial<Settings> = old === undefined ? current : fromDeprecated(old, before["security.require_2fa"]);
      const changed = deps.settings.update(patch, c.get("user")?.id ?? null);
      annotateAudit(c, {
        targetType: "settings",
        metadata: {
          changed: Object.fromEntries(changed.map((k) => [k, { from: before[k], to: patch[k] }])),
          ...(old === undefined ? {} : { deprecated: [DEPRECATED_REQUIRE_2FA_ADMINS] }),
        },
      });
      return c.json({ settings: publicSettings(deps.settings.all()) });
    });
}
