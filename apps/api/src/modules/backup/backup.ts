import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { backupDatabase } from "@rampart/db";
import { AUTH_SECRET_FILE } from "../../lib/secret.ts";
import { SECRET_KEY_FILE } from "../../lib/secret-box.ts";
import { IDENTITY_KEY_FILE } from "../agents/identity.ts";

export interface BackupResult {
  dir: string;
  files: string[];
}

/**
 * A consistent copy of what can't be recreated, safe while Rampart runs:
 * - the database, through SQLite's online backup API (no torn copy of a
 *   database in WAL mode, which a plain `cp` can produce);
 * - the auth secret file, if the secret isn't set through the environment
 *   (without it, sessions end and 2FA enrolments can't be read);
 * - the secret key file, likewise (without it, notification channel secrets
 *   can't be decrypted and must be entered again);
 * - Rampart's identity key (agents check it on every connection: without
 *   it, every agent must enroll again).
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
  const db = join(dir, "rampart.db");
  await backupDatabase(opts.databasePath, db);
  chmodSync(db, 0o600);
  files.push(db);

  for (const file of [AUTH_SECRET_FILE, SECRET_KEY_FILE, IDENTITY_KEY_FILE]) {
    const secret = join(opts.dataDir, file);
    if (!existsSync(secret)) continue;
    const target = join(dir, file);
    copyFileSync(secret, target);
    chmodSync(target, 0o600);
    files.push(target);
  }
  return { dir, files };
}
