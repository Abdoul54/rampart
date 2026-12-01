import type { Role } from "@bulkhead/shared";
import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./auth.ts";
import { environments } from "./environments.ts";

/** The three built-in roles, seeded on startup. `id` is the role key ("admin", ...). */
export const roles = sqliteTable("roles", {
  id: text("id").$type<Role>().primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * Role grants. `environmentId = null` is a global grant; otherwise the role is
 * scoped to that environment, and is deleted with it.
 */
export const userRoles = sqliteTable(
  "user_roles",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    roleId: text("role_id")
      .$type<Role>()
      .notNull()
      .references(() => roles.id, { onDelete: "restrict" }),
    environmentId: text("environment_id").references(() => environments.id, {
      onDelete: "cascade",
    }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    /** Who granted it; null for the first admin created by setup. */
    createdBy: text("created_by"),
  },
  (t) => [
    index("user_roles_user_id_idx").on(t.userId),
    // SQLite treats NULLs as distinct in UNIQUE, so coalesce the scope.
    uniqueIndex("user_roles_unique_grant").on(
      t.userId,
      t.roleId,
      sql`coalesce(${t.environmentId}, '')`,
    ),
  ],
);
