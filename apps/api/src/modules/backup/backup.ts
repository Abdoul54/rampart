import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { backupDatabase } from "@bulkhead/db";
import { AUTH_SECRET_FILE } from "../../lib/secret.ts";

export interface BackupResult {
  dir: string;
  files: string[];
}

/**
 * A consistent copy of what can't be recreated, safe while Bulkhead runs:
 * - the database, through SQLite's online backup API (no torn copy of a
 *   database in WAL mode, which a plain `cp` can produce);
 * - the auth secret file, if the secret isn't set through the environment
 *   (without it, sessions end and 2FA enrolments can't be read).
 * Not included: the Trivy DB (downloaded again) and stack working folders
 * (rebuilt from the database on the next deploy).
 *
 * Written to <dataDir>/backups/<UTC timestamp>/ (mode 700): copy it off the
 * volume, it is not a backup while it sits next to the original.
 */
export async function createBackup(opts: { databasePath: string; dataDir: string; now?: Date }): Promise<BackupResult> {
  const stamp = (opts.now ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const dir = join(opts.dataDir, "backups", stamp);
  mkdirSync(join(opts.dataDir, "backups"), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { mode: 0o700 });

  const files: string[] = [];
  const db = join(dir, "bulkhead.db");
  await backupDatabase(opts.databasePath, db);
  chmodSync(db, 0o600);
  files.push(db);

  const secret = join(opts.dataDir, AUTH_SECRET_FILE);
  if (existsSync(secret)) {
    const target = join(dir, AUTH_SECRET_FILE);
    copyFileSync(secret, target);
    chmodSync(target, 0o600);
    files.push(target);
  }
  return { dir, files };
}
