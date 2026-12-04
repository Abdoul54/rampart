import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "@bulkhead/db";
import { afterEach, describe, expect, it } from "vitest";
import { createBackup } from "./backup.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() ?? "", { recursive: true, force: true });
});

describe("backup", () => {
  it("copies the live WAL database consistently and the auth secret, mode 600 in a 700 folder", async () => {
    const data = mkdtempSync(join(tmpdir(), "bh-backup-"));
    dirs.push(data);
    const dbPath = join(data, "bulkhead.db");
    const live = createDb(dbPath).$client; // WAL mode, like the server
    live.exec("create table t (n integer)");
    const insert = live.prepare("insert into t values (?)");
    for (let i = 0; i < 500; i++) insert.run(i);
    // Rows still only in the WAL (no checkpoint): a plain file copy would miss them.
    expect(live.pragma("wal_checkpoint(PASSIVE)", { simple: false })).toBeTruthy();
    for (let i = 500; i < 1000; i++) insert.run(i);
    writeFileSync(join(data, "auth-secret"), "s".repeat(48), { mode: 0o600 });

    const { dir, files } = await createBackup({ databasePath: dbPath, dataDir: data, now: new Date("2026-12-04T10:00:00Z") });
    live.close();

    expect(dir).toBe(join(data, "backups", "2026-12-04T10-00-00-000Z"));
    expect(files.map((f) => f.slice(dir.length + 1)).sort()).toEqual(["auth-secret", "bulkhead.db"]);
    const copy = createDb(join(dir, "bulkhead.db")).$client;
    expect((copy.prepare("select count(*) as n from t").get() as { n: number }).n).toBe(1000);
    expect(copy.pragma("integrity_check", { simple: true })).toBe("ok");
    copy.close();
    expect(readFileSync(join(dir, "auth-secret"), "utf8")).toBe("s".repeat(48));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const f of files) expect(statSync(f).mode & 0o777).toBe(0o600);
  });

  it("without a secret file (secret from the environment) only the database is copied", async () => {
    const data = mkdtempSync(join(tmpdir(), "bh-backup-"));
    dirs.push(data);
    createDb(join(data, "bulkhead.db")).$client.close();
    const { files } = await createBackup({ databasePath: join(data, "bulkhead.db"), dataDir: data });
    expect(files).toHaveLength(1);
  });

  it("refuses a missing database instead of creating an empty one", async () => {
    const data = mkdtempSync(join(tmpdir(), "bh-backup-"));
    dirs.push(data);
    await expect(createBackup({ databasePath: join(data, "nope.db"), dataDir: data })).rejects.toThrow();
  });
});
