import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

describe("migration 0003 (environments + user_roles FK) on an existing database", () => {
  it("keeps global grants, drops dangling scoped grants, then enforces the FK", () => {
    const db = createDb(IN_MEMORY);
    runMigrations(db, migrationsUpTo(3)); // state before environments existed
    const sqlite = db.$client;
    const now = Date.now();
    sqlite.prepare("insert into roles values ('admin','Admin','',?), ('viewer','Viewer','',?)").run(now, now);
    sqlite.prepare("insert into users values ('u1','A','a@x.io',1,null,?,?)").run(now, now);
    sqlite.prepare("insert into user_roles values ('g1','u1','admin',null,?,null)").run(now);
    sqlite.prepare("insert into user_roles values ('g2','u1','viewer','env-that-never-existed',?,null)").run(now);

    runMigrations(db); // upgrade

    expect(sqlite.prepare("select id from user_roles order by id").all()).toEqual([{ id: "g1" }]);
    expect(sqlite.prepare("pragma foreign_key_check").all()).toEqual([]);

    expect(() =>
      sqlite.prepare("insert into user_roles values ('g3','u1','viewer','missing',?,null)").run(now),
    ).toThrow(/FOREIGN KEY/);

    sqlite.prepare("insert into environments (id,name,endpoint,created_at,updated_at) values ('e1','local','unix:///x',?,?)").run(now, now);
    sqlite.prepare("insert into user_roles values ('g4','u1','viewer','e1',?,null)").run(now);
    sqlite.prepare("delete from environments where id = 'e1'").run();
    expect(sqlite.prepare("select id from user_roles where id = 'g4'").get()).toBeUndefined();

    // The hand-fixed expression index still enforces one grant per scope.
    expect(() => sqlite.prepare("insert into user_roles values ('g5','u1','admin',null,?,null)").run(now)).toThrow(/UNIQUE/);
    expect(() =>
      sqlite.prepare("insert into environments (id,name,endpoint,created_at,updated_at) values ('e2','LOCAL','unix:///y',?,?), ('e3','local','unix:///z',?,?)").run(now, now, now, now),
    ).toThrow(/UNIQUE/);
  });
});
