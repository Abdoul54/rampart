import type {
  ChannelType,
  DeliveryStatus,
  FindingSeverity,
  NotificationEventType,
  NotificationPayload,
} from "@rampart/shared";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { users } from "./auth.ts";

/**
 * Notification channels. Secrets (webhook URLs, tokens, the SMTP password)
 * are only ever stored sealed (AES-256-GCM, see apps/api/src/lib/secret-box.ts),
 * with their last 4 characters kept apart for display.
 */
export const notificationChannels = sqliteTable("notification_channels", {
  id: text("id").primaryKey(),
  type: text("type").$type<ChannelType>().notNull(),
  name: text("name").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull(),
  /** Non-secret settings (JSON), per type. */
  config: text("config", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  /** field -> sealed value (JSON). */
  secrets: text("secrets", { mode: "json" }).$type<Record<string, string>>().notNull(),
  /** field -> last 4 characters (JSON). */
  secretHints: text("secret_hints", { mode: "json" }).$type<Record<string, string>>().notNull(),
  events: text("events", { mode: "json" }).$type<NotificationEventType[]>().notNull(),
  /** null: every environment. */
  environmentIds: text("environment_ids", { mode: "json" }).$type<string[] | null>(),
  minSeverity: text("min_severity").$type<FindingSeverity>().notNull(),
  digestMinutes: integer("digest_minutes").notNull(),
  /** Deliveries in a row that failed for good (reset by a success or a resume). */
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  pausedAt: integer("paused_at", { mode: "timestamp_ms" }),
  pausedReason: text("paused_reason"),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/** What happened, as it is sent (names and counts only: never env values). Kept 30 days. */
export const notificationEvents = sqliteTable(
  "notification_events",
  {
    id: text("id").primaryKey(),
    type: text("type").$type<NotificationEventType>().notNull(),
    severity: text("severity").$type<FindingSeverity>().notNull(),
    /** No foreign key: the event outlives the environment it was about. */
    environmentId: text("environment_id"),
    dedupeKey: text("dedupe_key").notNull(),
    payload: text("payload", { mode: "json" }).$type<NotificationPayload>().notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("notification_events_created").on(t.createdAt)],
);

/**
 * The outbox and the delivery log in one: one row per message to a channel.
 * A digest row is `collecting` until it's due, gathering events; then it's
 * `pending` like any other. Kept 30 days and at most 200 per channel.
 */
export const notificationDeliveries = sqliteTable(
  "notification_deliveries",
  {
    id: text("id").primaryKey(),
    channelId: text("channel_id")
      .notNull()
      .references(() => notificationChannels.id, { onDelete: "cascade" }),
    status: text("status").$type<DeliveryStatus>().notNull(),
    test: integer("test", { mode: "boolean" }).notNull().default(false),
    eventIds: text("event_ids", { mode: "json" }).$type<string[]>().notNull(),
    eventTypes: text("event_types", { mode: "json" }).$type<NotificationEventType[]>().notNull(),
    title: text("title").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }),
    responseStatus: integer("response_status"),
    error: text("error"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("notification_deliveries_due").on(t.status, t.nextAttemptAt),
    index("notification_deliveries_channel").on(t.channelId, t.createdAt),
  ],
);

/** Last time a dedupe key was sent to a channel: repeats within the window are dropped. */
export const notificationDedupe = sqliteTable(
  "notification_dedupe",
  {
    channelId: text("channel_id")
      .notNull()
      .references(() => notificationChannels.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    lastAt: integer("last_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.key] })],
);

export type NotificationChannelRow = typeof notificationChannels.$inferSelect;
export type NotificationEventRow = typeof notificationEvents.$inferSelect;
export type NotificationDeliveryRow = typeof notificationDeliveries.$inferSelect;
