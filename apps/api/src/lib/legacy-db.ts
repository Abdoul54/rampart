import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";

/** The default database file name before the project was renamed to Rampart. */
export const LEGACY_DATABASE_FILE = "bulkhead.db";

/**
 * One-time adoption of a database created before the rename: when the data dir
 * holds only `bulkhead.db` (and its -wal/-shm), rename the files to the new
 * default instead of starting on an empty database. Runs before the database is
 * opened. Only for the default path: an explicit DATABASE_PATH is used as given.
 *
 * Returns the old path when it renamed something.
 */
export function adoptLegacyDatabase(dataDir: string, databasePath: string): string | null {
  const legacy = join(dataDir, LEGACY_DATABASE_FILE);
  if (existsSync(databasePath) || !existsSync(legacy)) return null;
  // The main file last: if a rename fails half-way, the next start tries again.
  for (const suffix of ["-wal", "-shm", ""]) {
    if (existsSync(legacy + suffix)) renameSync(legacy + suffix, databasePath + suffix);
  }
  return legacy;
}
