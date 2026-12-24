import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { users } from "./auth.ts";
import { environments } from "./environments.ts";

/**
 * Image scans, keyed by image id (the config digest, sha256:…), never by
 * tag (CLAUDE.md rule 3). The image itself isn't stored: it lives in Docker.
 * environmentId records where the image was exported from; the result is
 * reused by any environment that has the same image id.
 */
export const SCAN_STATUSES = ["queued", "scanning", "done", "failed", "cancelled"] as const;
export const SCAN_TRIGGERS = ["manual", "pull", "event", "sweep", "initial"] as const;
export const VULN_SEVERITIES = ["critical", "high", "medium", "low", "unknown"] as const;

export const scans = sqliteTable(
  "scans",
  {
    id: text("id").primaryKey(),
    environmentId: text("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    /** sha256:… image id. */
    imageId: text("image_id").notNull(),
    /** A tag (or the id) for display, as known when queued. */
    imageRef: text("image_ref"),
    /** Normalized repositories (docker.io/library/nginx) at scan time, JSON string[]. */
    repositories: text("repositories", { mode: "json" }).$type<string[]>().notNull(),
    /** Registry digests (repo@sha256:…) at scan time, JSON string[]. */
    repoDigests: text("repo_digests", { mode: "json" }).$type<string[]>().notNull(),
    scanner: text("scanner", { enum: ["trivy"] }).notNull(),
    scannerVersion: text("scanner_version"),
    /** UpdatedAt of the vulnerability DB the scan used. */
    dbUpdatedAt: integer("db_updated_at", { mode: "timestamp_ms" }),
    status: text("status", { enum: SCAN_STATUSES }).notNull(),
    trigger: text("trigger", { enum: SCAN_TRIGGERS }).notNull(),
    requestedBy: text("requested_by").references(() => users.id, { onDelete: "set null" }),
    queuedAt: integer("queued_at", { mode: "timestamp_ms" }).notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    error: text("error"),
    /** How often the agent's connection was lost while this scan ran (it goes back to the queue a few times). */
    lostConnections: integer("lost_connections").notNull().default(0),
    /** Counts by severity, fixable counts, secrets, OS. JSON. */
    summary: text("summary", { mode: "json" }).$type<{
      counts: Record<(typeof VULN_SEVERITIES)[number], number>;
      fixable: Record<(typeof VULN_SEVERITIES)[number], number>;
      secrets: number;
      os: string | null;
      eosl: boolean;
    }>(),
  },
  (t) => [index("scans_image").on(t.imageId, t.finishedAt), index("scans_status").on(t.status), index("scans_env").on(t.environmentId, t.queuedAt)],
);

/** One row per vulnerable package in a finished scan. */
export const vulnerabilities = sqliteTable(
  "vulnerabilities",
  {
    id: text("id").primaryKey(),
    scanId: text("scan_id")
      .notNull()
      .references(() => scans.id, { onDelete: "cascade" }),
    /** CVE-…, GHSA-…, or a distro advisory id. */
    cveId: text("cve_id").notNull(),
    pkgName: text("pkg_name").notNull(),
    pkgPath: text("pkg_path"),
    /** "alpine 3.10.0" for OS packages, else the file path inside the image. */
    target: text("target").notNull(),
    installedVersion: text("installed_version").notNull(),
    /** Present when a fix is available. */
    fixedVersion: text("fixed_version"),
    severity: text("severity", { enum: VULN_SEVERITIES }).notNull(),
    title: text("title"),
  },
  (t) => [index("vulnerabilities_scan").on(t.scanId, t.severity), index("vulnerabilities_cve").on(t.cveId)],
);

/**
 * Secrets found in an image: where and which rule. The matched text and the
 * surrounding lines are never stored.
 */
export const imageSecrets = sqliteTable(
  "image_secrets",
  {
    id: text("id").primaryKey(),
    scanId: text("scan_id")
      .notNull()
      .references(() => scans.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    layerDiffId: text("layer_diff_id"),
    ruleId: text("rule_id").notNull(),
    category: text("category").notNull(),
    title: text("title").notNull(),
    severity: text("severity", { enum: VULN_SEVERITIES }).notNull(),
  },
  (t) => [index("image_secrets_scan").on(t.scanId)],
);

/**
 * Accepted CVEs, per environment + repository + CVE id, so an acceptance
 * survives new tags and digests. Rows are never deleted: revoking or
 * extending sets endedAt (extending also inserts the new acceptance).
 * Active = endedAt is null and acceptedUntil is in the future.
 */
export const cveAcceptances = sqliteTable(
  "cve_acceptances",
  {
    id: text("id").primaryKey(),
    environmentId: text("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    repository: text("repository").notNull(),
    cveId: text("cve_id").notNull(),
    reason: text("reason").notNull(),
    acceptedBy: text("accepted_by").references(() => users.id, { onDelete: "set null" }),
    acceptedAt: integer("accepted_at", { mode: "timestamp_ms" }).notNull(),
    acceptedUntil: integer("accepted_until", { mode: "timestamp_ms" }).notNull(),
    endedAt: integer("ended_at", { mode: "timestamp_ms" }),
    endedBy: text("ended_by").references(() => users.id, { onDelete: "set null" }),
    endReason: text("end_reason", { enum: ["revoked", "extended"] }),
  },
  (t) => [index("cve_acceptances_scope").on(t.environmentId, t.repository, t.cveId)],
);

/**
 * When an environment first saw each CVE id: on a finished scan of one of its
 * images, or on first evaluating an image scanned elsewhere. Scan detail rows
 * are pruned, so "new CVE" can't be derived from scan history; rows here are
 * never updated or deleted (only cascaded with their environment).
 */
export const cveFirstSeen = sqliteTable(
  "cve_first_seen",
  {
    environmentId: text("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    cveId: text("cve_id").notNull(),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.environmentId, t.cveId] })],
);

export type ScanRow = typeof scans.$inferSelect;
export type VulnerabilityRow = typeof vulnerabilities.$inferSelect;
export type ImageSecretRow = typeof imageSecrets.$inferSelect;
export type CveAcceptanceRow = typeof cveAcceptances.$inferSelect;
