/**
 * Consistent backup of the database and auth secret, safe while Bulkhead runs.
 *
 *   pnpm --filter api backup                                   (dev)
 *   docker compose exec bulkhead node /app/api/dist/backup.mjs (image)
 *
 * Writes <data>/backups/<timestamp>/ and prints its path. Copy it off the
 * volume (`docker compose cp bulkhead:/data/backups/<timestamp> .`).
 */
import { existsSync } from "node:fs";
import { loadConfig } from "../env.ts";
import { createBackup } from "../modules/backup/backup.ts";

if (existsSync(".env")) process.loadEnvFile(".env");
const config = loadConfig();
try {
  const { dir, files } = await createBackup({ databasePath: config.databasePath, dataDir: config.dataDir });
  console.log(`Backup written to ${dir}`);
  for (const f of files) console.log(`  ${f}`);
  if (!files.some((f) => f.endsWith("auth-secret"))) {
    console.log("  (no auth-secret file: the secret comes from BETTER_AUTH_SECRET; keep that value safe too)");
  }
} catch (error) {
  console.error(`Backup failed: ${(error as Error).message}`);
  process.exit(1);
}
