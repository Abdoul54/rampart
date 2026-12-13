export { backupDatabase, createDb, IN_MEMORY, type Db } from "./client.ts";
export {
  AUDIT_GENESIS,
  type AuditEntryInput,
  appendAuditRow,
  appendAuditRowInTransaction,
  auditRowHash,
  backfillAuditChain,
  canonicalJson,
  verifyAuditChain,
} from "./audit-chain.ts";
export { migrationsFolder, runMigrations, schemaVersion } from "./migrate.ts";
export { seedRoles } from "./seed.ts";
export * as schema from "./schema/index.ts";
export type { EnvironmentRow } from "./schema/environments.ts";
export type { AgentRow, SeenAddress } from "./schema/agents.ts";
export type { FindingEventRow, FindingRow } from "./schema/posture.ts";
export type { PolicyOverrideKind, PolicyOverrideRow, PolicyRow } from "./schema/policies.ts";
export type { UserLinkKind, UserLinkRow } from "./schema/users.ts";
export type { CveAcceptanceRow, ImageSecretRow, ScanRow, VulnerabilityRow } from "./schema/scans.ts";
export type { StackJobLogRow, StackRow } from "./schema/stacks.ts";
export type { PostureSnapshotRow } from "./schema/dashboard.ts";
export type { NotificationChannelRow, NotificationDeliveryRow, NotificationEventRow } from "./schema/notifications.ts";

// Consumers import query helpers from here, never from "drizzle-orm" directly:
// pnpm can create several peer-variants of drizzle-orm in a workspace, and
// mixing them breaks type identity between `Db` and `sql`/operators.
export {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
