import type { AuditEntryView } from "@bulkhead/shared";

/**
 * Spreadsheet apps execute cells starting with these as formulas (CSV/formula
 * injection). Audit rows contain user-influenced text (paths, names), so such
 * cells get a leading apostrophe.
 */
const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value);
  if (FORMULA_START.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export const CSV_HEADER = [
  "seq",
  "created_at",
  "actor",
  "actor_email",
  "action",
  "target_type",
  "target_ref",
  "environment",
  "outcome",
  "ip",
  "dropped",
  "metadata",
  "hash",
  "prev_hash",
]
  .map(csvCell)
  .join(",");

function actorLabel(e: AuditEntryView): string {
  if (e.actor.kind === "user") return e.actor.name ?? e.actor.id;
  if (e.actor.kind === "cli") return e.actor.osUser ? `cli (${e.actor.osUser})` : "cli";
  return "anonymous";
}

export function csvRow(e: AuditEntryView): string {
  return [
    e.seq,
    e.createdAt,
    actorLabel(e),
    e.actor.kind === "user" ? e.actor.email : null,
    e.action,
    e.targetType,
    e.targetRef,
    e.envName ?? e.envId,
    e.outcome,
    e.ip,
    e.dropped,
    e.metadata,
    e.hash,
    e.prevHash,
  ]
    .map((v) => csvCell(typeof v === "number" ? String(v) : v))
    .join(",");
}
