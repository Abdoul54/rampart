import { createHash, randomUUID } from "node:crypto";
import { type AuditVerifyResult, auditOutcomeOf } from "@bulkhead/shared";
import { asc, desc, gt, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "./client.ts";
import { type AuditLogRow, auditLog } from "./schema/audit.ts";

/**
 * Tamper-evident audit chain.
 *
 * hash = SHA-256(canonical JSON of every column + prev_hash). The first row's
 * prev_hash is GENESIS. Rows are ordered by `seq`.
 *
 * Detects: edits to any row and deletions in the middle (made by bypassing the
 * UPDATE/DELETE triggers, e.g. editing the SQLite file).
 * Does NOT detect: truncation of the newest rows, or a full rewrite by someone
 * who recomputes every hash (no secret is involved). Anchoring the head outside
 * the database (Phase 2) closes both; verify returns the head for that.
 */

export const AUDIT_GENESIS = "0".repeat(64);

/** JSON with object keys sorted recursively; stable across runs and engines. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

type Chained = Pick<
  AuditLogRow,
  "id" | "userId" | "action" | "targetType" | "targetRef" | "envId" | "metadata" | "ip" | "createdAt"
> & { seq: number; outcome: string };

export function auditRowHash(row: Chained, prevHash: string): string {
  const payload = canonicalJson({
    seq: row.seq,
    id: row.id,
    userId: row.userId,
    action: row.action,
    targetType: row.targetType,
    targetRef: row.targetRef,
    envId: row.envId,
    outcome: row.outcome,
    metadata: row.metadata,
    ip: row.ip,
    createdAt: row.createdAt.getTime(),
    prevHash,
  });
  return createHash("sha256").update(payload).digest("hex");
}

export interface AuditEntryInput {
  action: string;
  userId: string | null;
  targetType: string | null;
  targetRef: string | null;
  envId: string | null;
  ip: string | null;
  metadata: Record<string, unknown>;
}

/** A Db or a transaction handle (both expose the query builder). */
type Executor = Pick<Db, "select" | "insert">;

function append(tx: Executor, entry: AuditEntryInput, now: Date): AuditLogRow {
  const head = tx
    .select({ seq: auditLog.seq, hash: auditLog.hash })
    .from(auditLog)
    .where(isNotNull(auditLog.seq))
    .orderBy(desc(auditLog.seq))
    .limit(1)
    .get();
  const row = {
    id: randomUUID(),
    seq: (head?.seq ?? 0) + 1,
    ...entry,
    outcome: auditOutcomeOf(entry.metadata),
    createdAt: now,
    prevHash: head?.hash ?? AUDIT_GENESIS,
  };
  const full = { ...row, hash: auditRowHash(row, row.prevHash) };
  tx.insert(auditLog).values(full).run();
  return full;
}

/**
 * The only way rows get into audit_log. One IMMEDIATE transaction takes the
 * write lock before reading the head, so writers (this process, the CLI, …)
 * are serialized and the chain can't fork; `prev_hash` is unique as a backstop.
 */
export function appendAuditRow(db: Db, entry: AuditEntryInput, now: Date = new Date()): AuditLogRow {
  return db.transaction((tx) => append(tx, entry, now), { behavior: "immediate" });
}

/** For callers already inside an IMMEDIATE transaction (e.g. password reset). */
export function appendAuditRowInTransaction(tx: Executor, entry: AuditEntryInput, now: Date = new Date()) {
  return append(tx, entry, now);
}

/**
 * Hash rows written before the chain existed (seq/hash null), in insertion
 * order. Runs only if such rows exist: on normal startups this is one COUNT
 * query and nothing else. The UPDATE/DELETE triggers are dropped and recreated
 * from their exact stored SQL inside the same transaction, so they are never
 * missing outside it. Returns the number of rows backfilled.
 */
export function backfillAuditChain(db: Db): number {
  // Nothing to do on a schema from before the chain migration (partial migrations).
  const columns = db.$client.pragma("table_info(audit_log)") as { name: string }[];
  if (!columns.some((c) => c.name === "hash")) return 0;

  const pending = db.select({ n: sql<number>`count(*)` }).from(auditLog).where(isNull(auditLog.hash)).get();
  if (!pending || pending.n === 0) return 0;

  const sqlite = db.$client;
  return sqlite.transaction(() => {
    const triggers = sqlite
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit_log'")
      .all() as { name: string; sql: string }[];
    for (const t of triggers) sqlite.exec(`DROP TRIGGER "${t.name.replaceAll('"', '""')}"`);

    const head = sqlite
      .prepare("SELECT seq, hash FROM audit_log WHERE seq IS NOT NULL ORDER BY seq DESC LIMIT 1")
      .get() as { seq: number; hash: string } | undefined;
    let seq = head?.seq ?? 0;
    let prevHash = head?.hash ?? AUDIT_GENESIS;

    const rows = db.select().from(auditLog).where(isNull(auditLog.hash)).orderBy(sql`rowid`).all();
    const update = sqlite.prepare("UPDATE audit_log SET seq = ?, outcome = ?, prev_hash = ?, hash = ? WHERE id = ?");
    for (const row of rows) {
      seq += 1;
      const chained = { ...row, seq, outcome: row.outcome ?? auditOutcomeOf(row.metadata) };
      const hash = auditRowHash(chained, prevHash);
      update.run(seq, chained.outcome, prevHash, hash, row.id);
      prevHash = hash;
    }

    for (const t of triggers) sqlite.exec(t.sql);
    return rows.length;
  }).immediate();
}

/**
 * Walk the chain in seq order and report the first broken row. Reads in
 * chunks and yields to the event loop between them, so a long log doesn't
 * block the API.
 */
export async function verifyAuditChain(db: Db, opts: { chunk?: number } = {}): Promise<AuditVerifyResult> {
  const chunk = opts.chunk ?? 2_000;

  const unhashed = db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(isNull(auditLog.hash))
    .orderBy(sql`rowid`)
    .limit(1)
    .get();

  let rows = 0;
  let expectedSeq = 1;
  let prevHash = AUDIT_GENESIS;
  let lastSeq = 0;

  for (;;) {
    const page = db
      .select()
      .from(auditLog)
      .where(gt(auditLog.seq, lastSeq))
      .orderBy(asc(auditLog.seq))
      .limit(chunk)
      .all();
    if (page.length === 0) break;

    for (const row of page) {
      const seq = row.seq as number;
      const broken = (reason: "hash_mismatch" | "prev_hash_mismatch" | "sequence_gap") =>
        ({ ok: false, rows, brokenAt: { id: row.id, seq, reason } }) as const;
      if (seq !== expectedSeq) return broken("sequence_gap");
      if (row.prevHash !== prevHash) return broken("prev_hash_mismatch");
      if (!row.hash || !row.outcome || auditRowHash({ ...row, seq, outcome: row.outcome }, prevHash) !== row.hash) {
        return broken("hash_mismatch");
      }
      rows += 1;
      expectedSeq = seq + 1;
      prevHash = row.hash;
      lastSeq = seq;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }

  if (unhashed) return { ok: false, rows, brokenAt: { id: unhashed.id, seq: null, reason: "unhashed" } };
  return { ok: true, rows, head: rows ? { seq: lastSeq, hash: prevHash } : null };
}
