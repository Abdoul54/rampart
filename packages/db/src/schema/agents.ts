import type { AgentMode } from "@rampart/shared";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { environments } from "./environments.ts";
import { users } from "./auth.ts";

/**
 * The agent of an agent environment: its public key (the only credential:
 * there is no shared secret) and what it last reported. Mode, version and
 * hostname are the agent's own word, for display; its allowlist is what
 * enforces the mode. Connection state is live (the tunnel registry).
 * Revoking (or rotating Rampart's identity) sets revokedAt; the row stays
 * for its history until the environment is deleted.
 */
export const agents = sqliteTable("agents", {
  environmentId: text("environment_id")
    .primaryKey()
    .references(() => environments.id, { onDelete: "cascade" }),
  /** Raw Ed25519 public key, base64url; null until enrolled. Kept when revoked, so only that key's holder learns it was revoked. */
  publicKey: text("public_key"),
  keyFingerprint: text("key_fingerprint"),
  enrolledAt: integer("enrolled_at", { mode: "timestamp_ms" }),
  revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  mode: text("mode").$type<AgentMode>(),
  version: text("version"),
  protocol: integer("protocol"),
  hostname: text("hostname"),
  remoteAddress: text("remote_address"),
  lastConnectedAt: integer("last_connected_at", { mode: "timestamp_ms" }),
  /** First connection since the key was enrolled (null until then): that one is audited. */
  firstConnectedAt: integer("first_connected_at", { mode: "timestamp_ms" }),
  /**
   * Addresses this agent has connected from (IPv6 by /64), most recently
   * used first, at most 16: a connection from any other is audited and
   * notified (agent.new_address). Reset at enrollment to the address the
   * token was spent from.
   */
  seenAddresses: text("seen_addresses", { mode: "json" }).$type<SeenAddress[]>().notNull().default([]),
});

export interface SeenAddress {
  /** The address, or its /64 for IPv6; "unknown" when the socket gave none. */
  key: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export type AgentRow = typeof agents.$inferSelect;

/**
 * One-time enrollment tokens (`rpa_<id>.<secret>`): only a SHA-256 of the
 * secret is kept, compared in constant time. Single use (usedAt), an hour
 * to live, and issuing a new one for an environment removes its unused ones.
 */
export const agentEnrollments = sqliteTable(
  "agent_enrollments",
  {
    id: text("id").primaryKey(),
    environmentId: text("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    secretHash: text("secret_hash").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
    /** Where the token was spent from. */
    usedFromIp: text("used_from_ip"),
  },
  (t) => [index("agent_enrollments_env").on(t.environmentId, t.createdAt)],
);

export type AgentEnrollmentRow = typeof agentEnrollments.$inferSelect;
