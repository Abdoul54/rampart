import {
  createChannelSchema,
  deleteChannelSchema,
  updateChannelSchema,
  updateNotificationSettingsSchema,
} from "@rampart/shared";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../lib/context.ts";
import { rateLimit } from "../../lib/rate-limit.ts";
import { requirePermission } from "../../lib/rbac.ts";
import { validate } from "../../lib/validate.ts";
import { auditAction } from "../audit/middleware.ts";
import { annotateAudit } from "../audit/service.ts";
import type { NotificationService } from "./service.ts";

const idParams = z.object({ id: z.string().min(1).max(64) });
const MANAGE = requirePermission("notifications:manage");
const actorOf = (c: Context<AppEnv>) => ({ id: c.get("user")?.id ?? null });

/**
 * Mounted at /api/notifications. Everything needs notifications:manage with
 * a global grant (admins): channels see events from every environment and
 * hold credentials. Secrets are write-only: responses carry `{ set, last4 }`
 * and audit rows name the secret fields that changed, never their values.
 */
export function notificationRoutes(deps: { notifications: NotificationService; testLimit?: { max: number; windowMs: number; now?: () => number } }) {
  const { notifications } = deps;
  const testLimit = rateLimit(deps.testLimit ?? { max: 10, windowMs: 60_000 });
  return new Hono<AppEnv>()
    .get("/channels", MANAGE, (c) => c.json({ channels: notifications.list() }))
    .post("/channels", auditAction("notifications.channel_create"), MANAGE, validate("json", createChannelSchema), (c) => {
      const input = c.req.valid("json");
      const created = notifications.create(input, actorOf(c));
      const ch = created.channel;
      annotateAudit(c, {
        targetType: "notification_channel",
        targetRef: ch.id,
        metadata: {
          name: ch.name,
          type: ch.type,
          target: ch.target,
          enabled: ch.enabled,
          events: ch.events,
          environmentIds: ch.environmentIds,
          minSeverity: ch.minSeverity,
          digestMinutes: ch.digestMinutes,
          config: ch.config,
          secretsSet: Object.keys(ch.secrets).filter((f) => ch.secrets[f]?.set),
          generated: Object.keys(created.revealed),
        },
      });
      c.header("Cache-Control", "no-store");
      return c.json(created, 201);
    })
    .get("/channels/:id", MANAGE, validate("param", idParams), (c) => c.json({ channel: notifications.get(c.req.valid("param").id) }))
    .patch("/channels/:id", auditAction("notifications.channel_update"), MANAGE, validate("param", idParams), validate("json", updateChannelSchema), (c) => {
      const { id } = c.req.valid("param");
      annotateAudit(c, { targetType: "notification_channel", targetRef: id });
      const before = notifications.get(id);
      const { channel, changed, secretsChanged } = notifications.update(id, c.req.valid("json"), actorOf(c));
      const pick = (v: Record<string, unknown>) => Object.fromEntries(changed.map((k) => [k, v[k]]));
      annotateAudit(c, {
        metadata: {
          name: channel.name,
          type: channel.type,
          changed,
          from: pick(before as unknown as Record<string, unknown>),
          to: pick(channel as unknown as Record<string, unknown>),
          secretsChanged,
        },
      });
      return c.json({ channel });
    })
    .delete("/channels/:id", auditAction("notifications.channel_delete"), MANAGE, validate("param", idParams), validate("json", deleteChannelSchema), (c) => {
      const { id } = c.req.valid("param");
      annotateAudit(c, { targetType: "notification_channel", targetRef: id });
      const row = notifications.remove(id, c.req.valid("json").confirmName);
      annotateAudit(c, { metadata: { name: row.name, type: row.type } });
      return c.json({ ok: true });
    })
    .post("/channels/:id/resume", auditAction("notifications.channel_resume"), MANAGE, validate("param", idParams), (c) => {
      const { id } = c.req.valid("param");
      annotateAudit(c, { targetType: "notification_channel", targetRef: id });
      const channel = notifications.resume(id, actorOf(c));
      annotateAudit(c, { metadata: { name: channel.name } });
      return c.json({ channel });
    })
    .post("/channels/:id/test", auditAction("notifications.channel_test"), MANAGE, testLimit, validate("param", idParams), async (c) => {
      const { id } = c.req.valid("param");
      annotateAudit(c, { targetType: "notification_channel", targetRef: id });
      const result = await notifications.test(id, actorOf(c));
      annotateAudit(c, { metadata: { name: notifications.get(id).name, ok: result.ok, responseStatus: result.delivery.responseStatus, error: result.error } });
      return c.json({ ok: result.ok, delivery: result.delivery });
    })
    .get("/channels/:id/deliveries", MANAGE, validate("param", idParams), (c) => {
      c.header("Cache-Control", "no-store");
      return c.json({ deliveries: notifications.deliveries(c.req.valid("param").id) });
    })
    .get("/settings", MANAGE, (c) => c.json({ settings: notifications.settingsView() }))
    .put("/settings", auditAction("notifications.settings_update"), MANAGE, validate("json", updateNotificationSettingsSchema), (c) => {
      const { before, after } = notifications.updateSettings(c.req.valid("json").privateHosts, actorOf(c));
      annotateAudit(c, { targetType: "settings", targetRef: "notifications.private_hosts", metadata: { before, after } });
      return c.json({ settings: notifications.settingsView() });
    });
}
