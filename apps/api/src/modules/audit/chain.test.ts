import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  AUDIT_GENESIS,
  appendAuditRow,
  createDb,
  type Db,
  IN_MEMORY,
  migrationsFolder,
  runMigrations,
  verifyAuditChain,
} from "@bulkhead/db";
import { describe, expect, it, vi } from "vitest";

const entry = (action: string, metadata: Record<string, unknown> = { status: 200 }) => ({
  action,
  userId: null,
  targetType: null,
  targetRef: null,
  envId: null,
  ip: "203.0.113.1",
  metadata,
});

function freshDb(): Db {
  const db = createDb(IN_MEMORY);
  runMigrations(db);
  return db;
}

function seed(db: Db, n: number) {
  return Array.from({ length: n }, (_, i) => appendAuditRow(db, entry(`test.row${i + 1}`)));
}

/** Simulate someone editing the SQLite file directly: bypass the triggers. */
function dropTriggers(db: Db) {
  db.$client.exec("DROP TRIGGER audit_log_no_update; DROP TRIGGER audit_log_no_delete;");
}

describe("audit chain", () => {
  it("links each row to the previous one and verifies", async () => {
    const db = freshDb();
    const rows = seed(db, 5);
    expect(rows[0]?.prevHash).toBe(AUDIT_GENESIS);
    for (let i = 1; i < rows.length; i++) expect(rows[i]?.prevHash).toBe(rows[i - 1]?.hash);
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(await verifyAuditChain(db)).toEqual({ ok: true, rows: 5, head: { seq: 5, hash: rows[4]?.hash } });
  });

  it("verifies across chunk boundaries", async () => {
    const db = freshDb();
    seed(db, 25);
    expect(await verifyAuditChain(db, { chunk: 7 })).toMatchObject({ ok: true, rows: 25 });
  });

  it("reports an edited row", async () => {
    const db = freshDb();
    const rows = seed(db, 5);
    dropTriggers(db);
    db.$client.prepare("UPDATE audit_log SET action = 'nothing.to.see' WHERE id = ?").run(rows[2]?.id);
    expect(await verifyAuditChain(db)).toEqual({
      ok: false,
      rows: 2,
      brokenAt: { id: rows[2]?.id, seq: 3, reason: "hash_mismatch" },
    });
  });

  it("reports an edit to metadata only", async () => {
    const db = freshDb();
    const rows = seed(db, 3);
    dropTriggers(db);
    db.$client.prepare(`UPDATE audit_log SET metadata = '{"status":200,"note":"edited"}' WHERE id = ?`).run(rows[1]?.id);
    expect(await verifyAuditChain(db)).toMatchObject({ ok: false, brokenAt: { id: rows[1]?.id, reason: "hash_mismatch" } });
  });

  it("reports a deleted row (at the next row)", async () => {
    const db = freshDb();
    const rows = seed(db, 5);
    dropTriggers(db);
    db.$client.prepare("DELETE FROM audit_log WHERE id = ?").run(rows[2]?.id);
    expect(await verifyAuditChain(db)).toMatchObject({ ok: false, brokenAt: { id: rows[3]?.id, seq: 4, reason: "sequence_gap" } });
  });

  it("catches a rehashed row through the next row's prev_hash", async () => {
    const db = freshDb();
    const rows = seed(db, 4);
    dropTriggers(db);
    // Edit row 2 and recompute its own hash, but not the rest of the chain.
    const { auditRowHash } = await import("@bulkhead/db");
    const row = rows[1];
    if (!row) throw new Error("seed");
    const forged = { ...row, action: "forged" };
    const hash = auditRowHash({ ...forged, seq: 2, outcome: row.outcome ?? "success" }, row.prevHash ?? "");
    db.$client.prepare("UPDATE audit_log SET action = 'forged', hash = ? WHERE id = ?").run(hash, row.id);
    expect(await verifyAuditChain(db)).toMatchObject({ ok: false, brokenAt: { id: rows[2]?.id, reason: "prev_hash_mismatch" } });
  });

  it("documents the limit: truncating the newest rows is not detectable without an external anchor", async () => {
    const db = freshDb();
    const rows = seed(db, 5);
    dropTriggers(db);
    db.$client.prepare("DELETE FROM audit_log WHERE seq > 3").run();
    const result = await verifyAuditChain(db);
    expect(result).toMatchObject({ ok: true, rows: 3 });
    // ...but the head moved, which an externally anchored head would reveal.
    expect(result.ok && result.head?.hash).not.toBe(rows[4]?.hash);
  });

  it("can't fork: prev_hash is unique", () => {
    const db = freshDb();
    const [first] = seed(db, 2);
    expect(() =>
      db.$client
        .prepare("INSERT INTO audit_log (id, seq, action, metadata, created_at, prev_hash, hash) VALUES ('fork', 99, 'x', '{}', 0, ?, 'h')")
        .run(first?.hash),
    ).toThrow(/UNIQUE/);
  });
});

describe("concurrent writers", () => {
  // Real threads and real lock contention: slower under a busy CI machine.
  it("never fork the chain (separate connections, same file)", { timeout: 30_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "bulkhead-chain-"));
    const path = join(dir, "audit.db");
    const setup = createDb(path);
    runMigrations(setup);
    setup.$client.close();

    const WORKERS = 4;
    const ROWS = 100;
    const barrier = new Int32Array(new SharedArrayBuffer(8));
    barrier[1] = WORKERS;
    await Promise.all(
      Array.from(
        { length: WORKERS },
        (_, worker) =>
          new Promise<void>((resolve, reject) => {
            const w = new Worker(new URL("../../test/chain-worker.ts", import.meta.url), {
              workerData: { path, rows: ROWS, worker, barrier },
            });
            w.once("message", () => resolve());
            w.once("error", reject);
          }),
      ),
    );

    const db = createDb(path);
    const result = await verifyAuditChain(db);
    expect(result).toMatchObject({ ok: true, rows: WORKERS * ROWS });
    const seqs = db.$client.prepare("SELECT seq FROM audit_log ORDER BY seq").pluck().all() as number[];
    expect(seqs).toEqual(Array.from({ length: WORKERS * ROWS }, (_, i) => i + 1));
    // Writes really interleaved across workers (otherwise this test proves little).
    const workers = db.$client.prepare("SELECT json_extract(metadata, '$.worker') FROM audit_log ORDER BY seq").pluck().all();
    const switches = workers.filter((w, i) => i > 0 && w !== workers[i - 1]).length;
    expect(switches).toBeGreaterThan(WORKERS - 1);
    db.$client.close();
  });
});

/** Migrations folder truncated to the first `count` entries. */
function migrationsUpTo(count: number): string {
  const dir = mkdtempSync(join(tmpdir(), "bulkhead-migrations-"));
  cpSync(migrationsFolder, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: unknown[] };
  journal.entries = journal.entries.slice(0, count);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

describe("backfill of rows written before the chain", () => {
  function legacyDb() {
    const db = createDb(IN_MEMORY);
    runMigrations(db, migrationsUpTo(4)); // up to 0003: no chain columns yet
    const insert = db.$client.prepare("INSERT INTO audit_log (id, user_id, action, metadata, created_at) VALUES (?, NULL, ?, ?, ?)");
    // Random UUID-like ids on purpose: order must come from insertion, not id.
    insert.run("zzz-first", "auth.login", JSON.stringify({ status: 200, outcome: "success" }), 1000);
    insert.run("aaa-second", "auth.login", JSON.stringify({ status: 401, outcome: "failure" }), 2000);
    insert.run("mmm-third", "user.reset_password", JSON.stringify({ actor: "cli", outcome: "failure" }), 3000);
    return db;
  }

  it("hashes legacy rows in insertion order, sets outcomes, and keeps the triggers", async () => {
    const db = legacyDb();
    expect(runMigrations(db)).toEqual({ auditRowsBackfilled: 3 });

    const rows = db.$client.prepare("SELECT id, seq, outcome FROM audit_log ORDER BY seq").all();
    expect(rows).toEqual([
      { id: "zzz-first", seq: 1, outcome: "success" },
      { id: "aaa-second", seq: 2, outcome: "denied" },
      { id: "mmm-third", seq: 3, outcome: "error" },
    ]);
    expect(await verifyAuditChain(db)).toMatchObject({ ok: true, rows: 3 });

    // New rows continue the chain.
    appendAuditRow(db, entry("after.upgrade"));
    expect(await verifyAuditChain(db)).toMatchObject({ ok: true, rows: 4 });

    // Triggers are back.
    expect(() => db.$client.prepare("UPDATE audit_log SET action = 'x'").run()).toThrow(/append-only/);
    expect(() => db.$client.prepare("DELETE FROM audit_log").run()).toThrow(/append-only/);
  });

  it("does not run (no trigger drop/recreate) on a normal startup", () => {
    const db = legacyDb();
    runMigrations(db); // the upgrade: backfill runs once

    const exec = vi.spyOn(db.$client, "exec");
    const prepare = vi.spyOn(db.$client, "prepare");
    expect(runMigrations(db)).toEqual({ auditRowsBackfilled: 0 });
    const statements = [...exec.mock.calls.map((c) => String(c[0])), ...prepare.mock.calls.map((c) => String(c[0]))];
    expect(statements.filter((s) => /TRIGGER|UPDATE audit_log|sqlite_master/i.test(s))).toEqual([]);

    // And on a brand-new database it never runs either.
    const fresh = createDb(IN_MEMORY);
    const freshExec = vi.spyOn(fresh.$client, "exec");
    expect(runMigrations(fresh)).toEqual({ auditRowsBackfilled: 0 });
    expect(freshExec.mock.calls.filter((c) => /DROP TRIGGER/i.test(String(c[0])))).toEqual([]);
  });
});
