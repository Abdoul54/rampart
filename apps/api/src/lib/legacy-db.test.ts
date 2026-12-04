import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { adoptLegacyDatabase, LEGACY_DATABASE_FILE } from "./legacy-db.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() ?? "", { recursive: true, force: true });
});
const dataDir = () => {
  const d = mkdtempSync(join(tmpdir(), "rp-legacy-"));
  dirs.push(d);
  return d;
};

describe("adoptLegacyDatabase", () => {
  it("renames the pre-rename database and its WAL files to the new default, once", () => {
    const data = dataDir();
    for (const s of ["", "-wal", "-shm"]) writeFileSync(join(data, LEGACY_DATABASE_FILE + s), `old${s}`);
    const target = join(data, "rampart.db");

    expect(adoptLegacyDatabase(data, target)).toBe(join(data, LEGACY_DATABASE_FILE));
    for (const s of ["", "-wal", "-shm"]) {
      expect(readFileSync(target + s, "utf8")).toBe(`old${s}`);
      expect(existsSync(join(data, LEGACY_DATABASE_FILE + s))).toBe(false);
    }
    expect(adoptLegacyDatabase(data, target)).toBeNull();
  });

  it("never touches anything when the new database already exists", () => {
    const data = dataDir();
    writeFileSync(join(data, "rampart.db"), "new");
    writeFileSync(join(data, LEGACY_DATABASE_FILE), "old");
    expect(adoptLegacyDatabase(data, join(data, "rampart.db"))).toBeNull();
    expect(readFileSync(join(data, "rampart.db"), "utf8")).toBe("new");
    expect(readFileSync(join(data, LEGACY_DATABASE_FILE), "utf8")).toBe("old");
  });

  it("does nothing on a fresh data dir", () => {
    const data = dataDir();
    expect(adoptLegacyDatabase(data, join(data, "rampart.db"))).toBeNull();
  });
});
