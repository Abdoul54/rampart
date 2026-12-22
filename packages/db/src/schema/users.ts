import type { UserNotice } from "@rampart/shared";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { sessions, users } from "./auth.ts";

export const USER_LINK_KINDS = ["invite", "password_reset"] as const;
export type UserLinkKind = (typeof USER_LINK_KINDS)[number];

/**
 * One-time links an admin hands to a user out of band (no email delivery):
 * an invite (set a first password) or a password reset. Only the SHA-256 of
 * the token is stored. A link is usable while usedAt, revokedAt are null and
 * expiresAt is in the future.
 */
export const userLinks = sqliteTable(
  "user_links",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: USER_LINK_KINDS }).notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    /** Set by the sweep that records the expiry in the audit log, once. */
    expiryRecordedAt: integer("expiry_recorded_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("user_links_user").on(t.userId, t.kind), index("user_links_expires").on(t.expiresAt)],
);

/** Last authenticated request per session (Better Auth only bumps updatedAt hourly). */
export const sessionActivity = sqliteTable("session_activity", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => sessions.id, { onDelete: "cascade" }),
  lastActiveAt: integer("last_active_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * One-time notes per user (USER_NOTICES in @rampart/shared). A dismissed note
 * keeps its row, so it never comes back, on any device.
 */
export const userNotices = sqliteTable(
  "user_notices",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    notice: text("notice").$type<UserNotice>().notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    dismissedAt: integer("dismissed_at", { mode: "timestamp_ms" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.notice] })],
);

/** Instance-wide settings, one JSON value per key (see SETTINGS in @rampart/shared). */
export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
});

export type UserLinkRow = typeof userLinks.$inferSelect;
