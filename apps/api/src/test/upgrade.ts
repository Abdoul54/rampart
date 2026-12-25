import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, type Db, IN_MEMORY, migrationsFolder, runMigrations } from "@rampart/db";

const LAST_OF_080 = "0016_two_factor_optional";

/** An empty database as 0.8.0 leaves it. A harness given it runs the migrations since, like the first start after an upgrade. */
export function emptyDatabase080(): Db {
  const dir = mkdtempSync(join(tmpdir(), "rampart-migrations-"));
  try {
    cpSync(migrationsFolder, dir, { recursive: true });
    const path = join(dir, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(path, "utf8")) as { entries: { tag: string }[] };
    const last = journal.entries.findIndex((e) => e.tag === LAST_OF_080);
    if (last < 0) throw new Error(`no migration ${LAST_OF_080}`);
    journal.entries = journal.entries.slice(0, last + 1);
    writeFileSync(path, JSON.stringify(journal));
    const db = createDb(IN_MEMORY);
    runMigrations(db, dir);
    return db;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
