import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, IN_MEMORY, migrationsFolder, runMigrations } from "@bulkhead/db";
import { describe, expect, it } from "vitest";

/** A copy of the migrations folder truncated to the first `count` entries. */
function migrationsUpTo(count: number): string {
  const dir = mkdtempSync(join(tmpdir(), "bulkhead-migrations-"));
  cpSync(migrationsFolder, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: unknown[] };
  journal.entries = journal.entries.slice(0, count);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

describe("migration 0009 (cve_first_seen) on an existing database", () => {
  it("backfills each environment's earliest finished scan per CVE, ignoring unfinished scans", () => {
    const db = createDb(IN_MEMORY);
    const legacy = migrationsUpTo(9); // up to 0008: no cve_first_seen yet
    runMigrations(db, legacy);
    rmSync(legacy, { recursive: true, force: true });
    const sqlite = db.$client;
    const env = sqlite.prepare("insert into environments (id,name,endpoint,created_at,updated_at) values (?,?,?,0,0)");
    env.run("e1", "one", "unix:///a");
    env.run("e2", "two", "unix:///b");
    const scan = sqlite.prepare(
      "insert into scans (id,environment_id,image_id,repositories,repo_digests,scanner,status,trigger,queued_at,finished_at) values (?,?,?,'[]','[]','trivy',?,'manual',0,?)",
    );
    scan.run("s1", "e1", "sha256:a", "done", 1_000);
    scan.run("s2", "e1", "sha256:a", "done", 5_000);
    scan.run("s3", "e2", "sha256:b", "done", 3_000);
    scan.run("s4", "e2", "sha256:c", "failed", 500);
    const vuln = sqlite.prepare(
      "insert into vulnerabilities (id,scan_id,cve_id,pkg_name,target,installed_version,severity) values (?,?,?,'pkg','t','1','critical')",
    );
    vuln.run("v1", "s1", "CVE-1");
    vuln.run("v2", "s2", "CVE-1");
    vuln.run("v3", "s2", "CVE-2");
    vuln.run("v4", "s3", "CVE-1");
    vuln.run("v5", "s4", "CVE-3");

    runMigrations(db); // upgrade

    expect(sqlite.prepare("select environment_id, cve_id, first_seen_at from cve_first_seen order by 1, 2").all()).toEqual([
      { environment_id: "e1", cve_id: "CVE-1", first_seen_at: 1_000 },
      { environment_id: "e1", cve_id: "CVE-2", first_seen_at: 5_000 },
      { environment_id: "e2", cve_id: "CVE-1", first_seen_at: 3_000 },
    ]);
    sqlite.prepare("delete from environments where id = 'e2'").run();
    expect(sqlite.prepare("select count(*) from cve_first_seen where environment_id = 'e2'").pluck().get()).toBe(0);
    sqlite.close();
  });
});
