import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDb, migrationsFolder, runMigrations, schemaVersion, seedRoles } from "@rampart/db";
import { loadConfig } from "./env.ts";
import { createAuth, createAuthEvents } from "./lib/auth.ts";
import { adoptLegacyDatabase } from "./lib/legacy-db.ts";
import { resolveAuthSecret, resolvePersistedSecret } from "./lib/secret.ts";
import { SECRET_KEY_FILE, SecretBox } from "./lib/secret-box.ts";

/**
 * Shared startup for the server and the CLI: config, DB (migrated + seeded),
 * auth secret and Better Auth. Both must hash passwords and open the DB the
 * same way.
 */
export function bootstrap() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const config = loadConfig();

  // The production bundle ships migrations next to it (tsdown copies them).
  const bundledMigrations = fileURLToPath(new URL("./drizzle", import.meta.url));
  if (config.databasePath === join(config.dataDir, "rampart.db")) {
    const adopted = adoptLegacyDatabase(config.dataDir, config.databasePath);
    if (adopted) console.log(`[db] Renamed ${adopted} to ${config.databasePath} (the project is now Rampart).`);
  }
  const db = createDb(config.databasePath);
  const folder = existsSync(bundledMigrations) ? bundledMigrations : migrationsFolder;
  const before = schemaVersion(db, folder).applied;
  const { auditRowsBackfilled } = runMigrations(db, folder);
  const after = schemaVersion(db, folder);
  const schema = { ...after, appliedNow: after.applied - before };
  if (auditRowsBackfilled > 0) {
    console.log(`[audit] Added ${auditRowsBackfilled} existing audit entries to the tamper-evident chain.`);
  }
  seedRoles(db);

  const secret = resolveAuthSecret({ envSecret: config.auth.secret, dataDir: config.dataDir });
  if (secret.source === "generated") {
    console.log(
      `[auth] Generated an auth secret at ${secret.path} (mode 600). Back it up with the database: losing it signs everyone out and voids every two-factor enrolment.`,
    );
  }

  const secretKey = resolvePersistedSecret({ envSecret: config.secretKey, envName: "RAMPART_SECRET_KEY", dataDir: config.dataDir, file: SECRET_KEY_FILE });
  if (secretKey.source === "generated") {
    console.log(`[secrets] Generated a secret key at ${secretKey.path} (mode 600). Back it up with the database: without it, stored notification secrets must be entered again.`);
  }
  const secretBox = new SecretBox(secretKey.secret);

  const authEvents = createAuthEvents();
  const auth = createAuth({
    db,
    secret: secret.secret,
    baseUrl: config.auth.baseUrl,
    trustedOrigins: config.auth.trustedOrigins,
    sameOrigin: config.auth.sameOrigin,
    trustProxy: config.trustProxy,
    secureCookies: config.auth.secureCookies,
    events: authEvents,
  });

  return { config, db, auth, authEvents, secretBox, schema };
}
