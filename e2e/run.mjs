#!/usr/bin/env node
// Run one browser e2e flow. See README.md.
//
//   node e2e/run.mjs <flow> [--base-url URL] [--token TOKEN] [--out DIR]
//                    [--docker-host tcp://…] [--data-dir DIR] [--chromium PATH] [--headed]
//
// Defaults come from e2e/.stack/env (written by `e2e/stack.sh up`); arguments win.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Run } from "./lib.mjs";

const here = new URL(".", import.meta.url).pathname;
const flows = readdirSync(join(here, "flows")).filter((f) => f.endsWith(".mjs")).map((f) => f.replace(/\.mjs$/, "")).sort();

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "base-url": { type: "string" },
    "setup-url": { type: "string" },
    token: { type: "string" },
    out: { type: "string" },
    "docker-host": { type: "string" },
    "data-dir": { type: "string" },
    chromium: { type: "string" },
    "expect-banner": { type: "string" },
    headed: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});
const flow = positionals[0];
if (values.help || !flow || !flows.includes(flow)) {
  console.log(`usage: node e2e/run.mjs <flow> [options]\n\nflows: ${flows.join(", ")}\n\nSee e2e/README.md for each flow's options.`);
  process.exit(values.help ? 0 : 2);
}

// e2e/stack.sh up writes these; explicit arguments override them.
const stackEnv = join(here, ".stack", "env");
const env = existsSync(stackEnv)
  ? Object.fromEntries(readFileSync(stackEnv, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]))
  : {};

const opts = {
  baseUrl: values["base-url"] ?? env.E2E_BASE_URL ?? "http://localhost:3001",
  setupUrl: values["setup-url"] ?? null,
  token: values.token ?? env.E2E_TOKEN ?? null,
  out: values.out ?? join(here, ".shots", flow),
  dockerHost: values["docker-host"] ?? env.E2E_DOCKER_HOST ?? null,
  dataDir: values["data-dir"] ?? env.E2E_DATA_DIR ?? null,
  // The agents flow: the agent's own Docker host, and Rampart's HTTPS address as a container there sees it.
  agentDockerHost: process.env.E2E_AGENT_DOCKER_HOST ?? env.E2E_AGENT_DOCKER_HOST ?? null,
  agentUrl: process.env.E2E_AGENT_URL ?? env.E2E_AGENT_URL ?? null,
  chromium: values.chromium ?? process.env.E2E_CHROMIUM ?? null,
  expectBanner: values["expect-banner"] ?? null,
  headed: values.headed,
};

console.log(`[e2e] ${flow} against ${opts.setupUrl ?? opts.baseUrl}; screenshots in ${opts.out}`);
const run = await new Run(opts).start();
let ok = false;
try {
  const { default: fn } = await import(`./flows/${flow}.mjs`);
  await fn(run);
  ok = run.summary();
} catch (error) {
  run.check(false, `ERROR ${error instanceof Error ? error.message : error}`);
  await run.shootAll("error").catch(() => {});
  run.summary();
} finally {
  await run.close();
}
process.exit(ok ? 0 : 1);
