import { appendAuditRow, appendAuditRowInTransaction, type AuditEntryInput, type Db } from "@bulkhead/db";
import type { Context } from "hono";
import { tryGetContext } from "hono/context-storage";
import type { AppEnv, AuditAnnotation } from "../../lib/context.ts";

export type AuditEntry = AuditEntryInput;

/**
 * Append a row to the hash-chained audit_log (see @bulkhead/db audit-chain).
 * Insert-only by design: there is deliberately no update or delete function,
 * and the DB rejects both via triggers.
 */
export function writeAudit(db: Db, entry: AuditEntry, now: Date = new Date()): void {
  appendAuditRow(db, entry, now);
}

/** Same, for callers already inside an IMMEDIATE transaction. */
export function writeAuditInTransaction(
  tx: Parameters<typeof appendAuditRowInTransaction>[0],
  entry: AuditEntry,
  now: Date = new Date(),
): void {
  appendAuditRowInTransaction(tx, entry, now);
}

/** Attach audit details to the current request; the audit middleware writes them. */
export function annotateAudit(c: Context<AppEnv>, annotation: AuditAnnotation): void {
  const previous = c.get("audit");
  c.set("audit", {
    ...previous,
    ...annotation,
    metadata: { ...previous?.metadata, ...annotation.metadata },
  });
}

/**
 * Same as annotateAudit, for code without the Hono context in scope (Better
 * Auth hooks run inside the request via AsyncLocalStorage). No-op outside a request.
 */
export function annotateCurrentRequest(annotation: AuditAnnotation): void {
  const c = tryGetContext<AppEnv>();
  if (c) annotateAudit(c, annotation);
}
