import { serve } from "@hono/node-server";
import pkg from "../package.json" with { type: "json" };
import { createApp } from "./app.ts";
import { bootstrap } from "./bootstrap.ts";
import { SetupService } from "./modules/auth/service.ts";

const { config, db, auth } = bootstrap();

const setup = new SetupService({ db, auth });
const setupToken = setup.start();
if (setupToken) {
  // Intentionally printed: whoever can read the server logs is trusted to
  // claim the instance. Changes every restart, dies once the admin exists.
  console.log(
    [
      "",
      "[setup] No admin account exists yet.",
      `[setup] Open ${config.auth.baseUrl}/setup and enter this one-time setup token:`,
      "",
      `    ${setupToken}`,
      "",
      "[setup] The token changes on every restart and stops working once the admin is created.",
      "",
    ].join("\n"),
  );
}

const app = createApp({ db, config, version: pkg.version, auth, setup });

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`[api] Bulkhead API listening on http://${info.address}:${info.port}`);
});

function shutdown(signal: string) {
  console.log(`[api] ${signal} received, shutting down`);
  server.close(() => {
    db.$client.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
