import { z } from "zod";

export const AUDIT_OUTCOMES = ["success", "denied", "error"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

/** HTTP statuses that mean "refused", as opposed to "failed". */
const DENIED_STATUSES = new Set([401, 403, 429]);

/**
 * Outcome of an audited action: success (< 400), denied (401/403/429), or
 * error (any other failure, including CLI failures without a status).
 */
export function auditOutcomeOf(metadata: Record<string, unknown>): AuditOutcome {
  const status = metadata.status;
  if (typeof status === "number") {
    if (status < 400) return "success";
    return DENIED_STATUSES.has(status) ? "denied" : "error";
  }
  return metadata.outcome === "success" ? "success" : "error";
}

const isoDate = z.iso.datetime({ offset: true });

/** Filters shared by the list and the export. */
export const auditFiltersSchema = z.object({
  /** A user id, "cli", "system" (Bulkhead itself) or "anonymous". */
  actor: z.string().max(128).optional(),
  /** Prefix match, e.g. "containers." */
  action: z.string().max(128).optional(),
  /** Exact target ref (e.g. a container id). */
  target: z.string().max(256).optional(),
  /** Also match container rows by name (OR'd with target): survives recreates. */
  targetName: z.string().max(256).optional(),
  targetType: z.string().max(64).optional(),
  env: z.string().max(128).optional(),
  outcome: z.enum(AUDIT_OUTCOMES).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
});
export type AuditFilters = z.infer<typeof auditFiltersSchema>;

export const auditListQuerySchema = auditFiltersSchema.extend({
  /** Return rows with seq < cursor (newest first). */
  cursor: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const auditExportQuerySchema = auditFiltersSchema.extend({
  format: z.enum(["csv", "json"]).default("csv"),
});

export type AuditActor =
  | { kind: "user"; id: string; name: string | null; email: string | null }
  | { kind: "cli"; osUser: string | null }
  /** Bulkhead itself (posture evaluation). */
  | { kind: "system" }
  | { kind: "anonymous" };

export interface AuditEntryView {
  id: string;
  seq: number | null;
  createdAt: string;
  actor: AuditActor;
  action: string;
  targetType: string | null;
  targetRef: string | null;
  envId: string | null;
  envName: string | null;
  outcome: AuditOutcome;
  ip: string | null;
  /** Unauthenticated failures dropped by the flood cap before this row. */
  dropped: number;
  metadata: Record<string, unknown>;
  hash: string | null;
  prevHash: string | null;
}

export interface AuditActorOption {
  actor: AuditActor;
  rows: number;
}

export type AuditVerifyResult =
  | { ok: true; rows: number; head: { seq: number; hash: string } | null }
  | {
      ok: false;
      rows: number;
      brokenAt: {
        id: string;
        seq: number | null;
        reason: "hash_mismatch" | "prev_hash_mismatch" | "sequence_gap" | "unhashed";
      };
    };
