/**
 * Rotate Rampart's identity key after a suspected compromise.
 *
 *   pnpm --filter api rotate-identity --yes                               (dev)
 *   docker compose exec rampart node /app/api/dist/rotate-identity.mjs --yes
 *
 * Every agent must enroll again afterwards (see ROTATE_USAGE). Recorded in
 * the audit log with actor "cli".
 */
import { userInfo } from "node:os";
import { bootstrap } from "../bootstrap.ts";
import { ROTATE_USAGE, rotateIdentity } from "../modules/agents/rotate.ts";

const args = process.argv.slice(2);
if (args.length !== 1 || args[0] !== "--yes") {
  console.error(ROTATE_USAGE);
  process.exit(2);
}

const { config, db } = bootstrap();
try {
  const result = rotateIdentity({ db, dataDir: config.dataDir, actor: "cli", osUser: userInfo().username });
  console.log(`Rampart's identity is now ${result.current}${result.previous ? ` (was ${result.previous})` : ""}.`);
  console.log(`Revoked ${result.agentsRevoked} agent(s). Enroll each agent again from Environments. Recorded in the audit log.`);
} catch (error) {
  console.error(`Rotation failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  db.$client.close();
}
