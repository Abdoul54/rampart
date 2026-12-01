import { randomUUID } from "node:crypto";
import { type Db, schema } from "@bulkhead/db";
import type { Context } from "hono";
import { tryGetContext } from "hono/context-storage";
import type { AppEnv, AuditAnnotation } from "../../lib/context.ts";

export interface AuditEntry {
  action: string;
  userId: string | null;
  targetType: string | null;
  targetRef: string | null;
  envId: string | null;
  ip: string | null;
  metadata: Record<string, unknown>;
}

/**
 * Append a row to audit_log. Insert-only by design: there is deliberately no
 * update or delete function here, and the DB rejects both via triggers.
 */
export function writeAudit(
  db: Pick<Db, "insert">, // a Db or a transaction
  entry: AuditEntry,
  now: Date = new Date(),
): void {
  db.insert(schema.auditLog)
    .values({ id: randomUUID(), ...entry, createdAt: now })
    .run();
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
