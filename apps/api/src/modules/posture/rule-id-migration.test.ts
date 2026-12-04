import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAuditRow, createDb, IN_MEMORY, migrationsFolder, runMigrations, verifyAuditChain } from "@rampart/db";
import { currentRuleId, findingsQuerySchema } from "@rampart/shared";
import { describe, expect, it } from "vitest";

/** A copy of the migrations folder truncated to the first `count` entries. */
function migrationsUpTo(count: number): string {
  const dir = mkdtempSync(join(tmpdir(), "rampart-migrations-"));
  cpSync(migrationsFolder, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: unknown[] };
  journal.entries = journal.entries.slice(0, count);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

describe("migration 0011 (BH- rule ids become RP-)", () => {
  it("renames finding rule ids, keeps acceptances and history, leaves the hash-chained audit rows as written", async () => {
    const db = createDb(IN_MEMORY);
    const legacy = migrationsUpTo(11); // up to 0010: Bulkhead's BH- ids
    runMigrations(db, legacy);
    rmSync(legacy, { recursive: true, force: true });
    const sqlite = db.$client;
    sqlite.prepare("insert into environments (id,name,endpoint,created_at,updated_at) values ('e1','local','unix:///a',0,0)").run();
    sqlite.prepare("insert into users (id,name,email,created_at,updated_at) values ('u1','Ada','ada@example.com',0,0)").run();
    const finding = sqlite.prepare(
      `insert into findings (id,environment_id,rule_id,target_type,target_ref,project,severity,status,detail,first_seen_at,last_seen_at,status_changed_at,accepted_by,reason,accepted_until)
       values (?,'e1',?,'service',?,'shop',?,?,'detail',0,0,0,?,?,?)`,
    );
    finding.run("f1", "BH-C002", "shop/proxy", "critical", "accepted", "u1", "Documented: the socket proxy", 9_000_000);
    finding.run("f2", "BH-C001", "shop/web", "high", "open", null, null, null);
    finding.run("f3", "BH-I003", "shop/web", "medium", "fixed", null, null, null);
    sqlite
      .prepare("insert into finding_events (id,finding_id,at,from_status,to_status,actor_id,reason,accepted_until) values ('ev1','f1',1,'open','accepted','u1','Documented: the socket proxy',9000000)")
      .run();
    // Audit rows written before the rename, hash-chained with their BH- ids.
    appendAuditRow(db, { action: "posture.accept", userId: "u1", targetType: "finding", targetRef: "f1", envId: "e1", ip: null, metadata: { ruleId: "BH-C002", subject: "shop/proxy" } });
    appendAuditRow(db, { action: "posture.revoke", userId: "u1", targetType: "finding", targetRef: "f2", envId: "e1", ip: null, metadata: { ruleId: "BH-C001", subject: "shop/web" } });
    const auditBefore = sqlite.prepare("select seq, hash, metadata from audit_log order by seq").all();
    expect(await verifyAuditChain(db)).toMatchObject({ ok: true, rows: 2 });

    runMigrations(db); // upgrade

    expect(sqlite.prepare("select id, rule_id, status, accepted_by, reason, accepted_until from findings order by id").all()).toEqual([
      { id: "f1", rule_id: "RP-C002", status: "accepted", accepted_by: "u1", reason: "Documented: the socket proxy", accepted_until: 9_000_000 },
      { id: "f2", rule_id: "RP-C001", status: "open", accepted_by: null, reason: null, accepted_until: null },
      { id: "f3", rule_id: "RP-I003", status: "fixed", accepted_by: null, reason: null, accepted_until: null },
    ]);
    expect(sqlite.prepare("select finding_id, to_status from finding_events").all()).toEqual([{ finding_id: "f1", to_status: "accepted" }]);
    // The chain is untouched and still verifies; the rows keep the ids they were written with.
    expect(sqlite.prepare("select seq, hash, metadata from audit_log order by seq").all()).toEqual(auditBefore);
    expect(await verifyAuditChain(db)).toMatchObject({ ok: true, rows: 2 });
    sqlite.close();
  });
});

describe("currentRuleId (display alias for rows written before the rename)", () => {
  it("maps BH- ids to RP-, leaves everything else alone", () => {
    expect(currentRuleId("BH-C002")).toBe("RP-C002");
    expect(currentRuleId("BH-I001")).toBe("RP-I001");
    expect(currentRuleId("RP-C002")).toBe("RP-C002");
    expect(currentRuleId("BH-")).toBe("BH-");
    expect(currentRuleId("XBH-C002")).toBe("XBH-C002");
  });

  it("old ?rule=BH-… links still filter findings, by the current id", () => {
    expect(findingsQuerySchema.parse({ rule: "BH-C002" }).rule).toBe("RP-C002");
    expect(findingsQuerySchema.parse({ rule: "RP-C002" }).rule).toBe("RP-C002");
    expect(findingsQuerySchema.safeParse({ rule: "XX-C002" }).success).toBe(false);
  });
});
