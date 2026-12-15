// Dogfood gate, agent half: Rampart's agent on a second Docker daemon, through
// Rampart's own public API, signed in as the admin scripts/dogfood-check.mjs
// created (DOGFOOD_ADMIN_FILE). scripts/dogfood.sh runs the Docker half.
//
//   node scripts/dogfood-agent.mjs enroll <rampart-url> <agent-url>
//       adds the agent environment and prints the enrollment env file
//       (RAMPART_URL, RAMPART_PIN, RAMPART_IDENTITY, RAMPART_ENROLL_TOKEN)
//   node scripts/dogfood-agent.mjs check <rampart-url> <full|read-only>
//       the agent is connected and reports that mode; in full mode its image is
//       scanned through the tunnel (fixable critical/high CVEs or secrets fail,
//       as for the other images); posture is exactly RP-C002 on the agent, exempt
//       because Rampart verified it; the built-in strict policy flags nothing.
//       In read-only mode a change Rampart asks for is refused by the agent.
import { readFileSync } from "node:fs";
import { client, fail, finish, gateImage, info, pass, sleep, waitForScanner } from "./dogfood-lib.mjs";

const [command, base, arg] = process.argv.slice(2);
const adminFile = process.env.DOGFOOD_ADMIN_FILE;
if (!["enroll", "check"].includes(command) || !base || !arg || !adminFile) {
  console.error("usage: DOGFOOD_ADMIN_FILE=… node scripts/dogfood-agent.mjs enroll <rampart-url> <agent-url> | check <rampart-url> <full|read-only>");
  process.exit(2);
}
const ENV_NAME = "dogfood-agent";
const { version } = JSON.parse(readFileSync(new URL("../apps/agent/package.json", import.meta.url), "utf8"));
const { api, signIn } = client(base);
await signIn(JSON.parse(readFileSync(adminFile, "utf8")));

if (command === "enroll") {
  const { environment, enrollment } = await api("/api/environments/agents", { method: "POST", body: { name: ENV_NAME, url: arg, trust: "pin" } });
  if (enrollment.trust.mode !== "pin" || !enrollment.trust.pins.length) throw new Error(`expected pinned trust, got ${JSON.stringify(enrollment.trust)}`);
  console.error(`  environment ${environment.name} (${environment.id}), Rampart's identity ${enrollment.identityFingerprint}, pins ${enrollment.trust.pins.join(", ")}`);
  // The env-file variant the docs give: the token stays out of shell history.
  process.stdout.write(
    [
      `RAMPART_URL=${enrollment.url}`,
      `RAMPART_PIN=${enrollment.trust.pins.join(",")}`,
      `RAMPART_IDENTITY=${enrollment.identityFingerprint}`,
      `RAMPART_ENROLL_TOKEN=${enrollment.token}`,
      "",
    ].join("\n"),
  );
  process.exit(0);
}

const mode = arg;
if (mode !== "full" && mode !== "read-only") throw new Error(`mode must be full or read-only, not ${mode}`);
console.log(`[dogfood] agent (${mode})`);
const { environments } = await api("/api/environments");
const env = environments.find((e) => e.name === ENV_NAME);
if (!env) throw new Error(`no environment ${ENV_NAME}: run enroll first`);
const E = `/api/environments/${env.id}`;

let agent = null;
for (let i = 0; i < 45 && !(agent?.connected && agent.mode === mode); i++) {
  ({ agent } = await api(`${E}/agent`));
  if (!(agent.connected && agent.mode === mode)) await sleep(2000);
}
agent.connected ? pass(`connected from ${agent.remoteAddress} (key ${agent.keyFingerprint})`) : fail(`agent not connected: ${JSON.stringify(agent)}`);
agent.mode === mode ? pass(`reports mode ${mode}`) : fail(`reports mode ${agent.mode}, expected ${mode}`);
agent.version === version ? pass(`reports version ${version}`) : fail(`reports version ${agent.version}, expected ${version}`);
agent.hostname ? pass(`reports host ${agent.hostname}`) : fail("reports no hostname");

// The environment is online once the health monitor checked it through the tunnel.
let status = "";
for (let i = 0; i < 30; i++) {
  status = (await api("/api/environments")).environments.find((e) => e.id === env.id)?.status ?? "";
  if (status === "online") break;
  await sleep(2000);
}
status === "online" ? pass("environment online (health checked through the tunnel)") : fail(`environment ${status}, expected online`);

const { containers } = await api(`${E}/containers`);
const self = containers.find((c) => /(^|\/)rampart-agent[:@]/.test(c.image));
if (!self) throw new Error(`the agent's container isn't listed: ${containers.map((c) => `${c.name} (${c.image})`).join(", ")}`);
pass(`containers listed through the tunnel: the agent is ${self.name} (${self.image})`);
const others = containers.filter((c) => c.id !== self.id);
if (others.length) fail(`unexpected containers on the agent's daemon (posture would judge them too): ${others.map((c) => c.name).join(", ")}`);

if (mode === "full") {
  await waitForScanner(api);
  await gateImage(api, E, self, "rampart-agent");
} else {
  // Rampart refuses up front (the agent reported read-only), with a clear reason, not a 502.
  // dogfood.sh then sends the same request past Rampart's API, for the agent's own allowlist.
  try {
    await api(`${E}/containers/${self.id}/restart`, { method: "POST", body: {} });
    fail("a restart through a read-only agent succeeded");
  } catch (error) {
    const code = error.json?.error?.code;
    error.status === 403 && code === "agent_read_only"
      ? pass(`a restart on the read-only agent is refused: ${error.json.error.message}`)
      : fail(`restart: expected 403 agent_read_only, got ${error.status} ${code ?? ""} ${error.message}`);
  }
  const { containers: after } = await api(`${E}/containers`);
  const again = after.find((c) => c.id === self.id);
  again?.state === "running" ? pass("and the agent's container kept running") : fail(`the agent's container is ${again?.state}`);
}

console.log("[dogfood] agent posture");
// One evaluation per environment every few seconds: the full-mode pass just ran one.
for (let i = 0; ; i++) {
  try {
    await api(`${E}/posture/evaluate`, { method: "POST" });
    break;
  } catch (error) {
    if (error.status !== 429 || i >= 8) throw error;
    await sleep(11_000);
  }
}
const { findings } = await api(`${E}/posture/findings?status=open,accepted`);
// Posture names a compose service's container stack/service, any other by its name.
const subject = self.stack && self.service ? `${self.stack}/${self.service}` : self.name;
for (const f of findings) {
  const text = `${f.ruleId} ${f.severity} on ${f.subject}: ${f.title}${f.exception ? ` (documented exception: ${f.exception})` : ""}`;
  if (f.ruleId !== "RP-C002" || f.subject !== subject) fail(text);
  else if (!f.exception || !f.exempt) fail(`${text}: expected an exempt documented exception (agent verification failed? see the API log)`);
  else pass(`expected: ${text}`);
}
if (!findings.some((f) => f.ruleId === "RP-C002" && f.subject === subject)) fail("RP-C002 on the agent not reported: is posture evaluating the agent's host at all?");

const { dryRun } = await api(`${E}/policy/dry-run`, { method: "POST", body: { policyId: "strict" } });
dryRun.counts.subjectsFlagged === 0
  ? pass("strict (dry run) flags nothing on the agent's host")
  : fail(`strict (dry run) flags ${dryRun.subjects.map((s) => `${s.subject}: ${s.items.map((i) => i.ruleId).join(", ")}`).join("; ")}`);
info(`agent last connected ${agent.lastConnectedAt}`);
finish();
