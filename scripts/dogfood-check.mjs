// Dogfood gate, API half (scripts/dogfood.sh runs the Docker half).
//
// Talks to a running Rampart (on a throwaway daemon) through its own public API,
// as an admin created with the setup token:
//   1. health: the API and the supervised UI are up;
//   2. scans the images Rampart ships (the app, flagged isSelf, and in compose
//      mode its socket proxy) and waits for the scans;
//   3. evaluates posture.
// DOGFOOD_MODE says which install it is:
//   compose    the recommended compose.yml: the only finding allowed is RP-C002 on
//              socket-proxy, as a documented exception (CLAUDE.md rule 7);
//   quick-try  the README's one-line docker run with the Docker socket: exactly
//              RP-C002, RP-C009, RP-C010, RP-C012 and RP-C018 on rampart, each with
//              the quick-try note and the compose link; another finding, or a
//              missing one, fails. The UI must be told to show its banner.
// Both fail on a fixable critical or high CVE, or any secret, in an image. A CVE
// with no fixed upstream release yet can be accepted, with a reason and an
// expiry, in scripts/dogfood-allow.json: the gate records it through Rampart's
// own risk acceptance, exactly as an admin would.
//
//   DOGFOOD_MODE=compose DOGFOOD_SETUP_TOKEN=… NODE_EXTRA_CA_CERTS=ca.pem node scripts/dogfood-check.mjs https://localhost:3102
const base = process.argv[2];
const token = process.env.DOGFOOD_SETUP_TOKEN;
if (!base || !token) {
  console.error("usage: DOGFOOD_SETUP_TOKEN=<token> node scripts/dogfood-check.mjs <base-url>");
  process.exit(2);
}
import { readFileSync } from "node:fs";

const ALLOWLIST = JSON.parse(readFileSync(new URL("./dogfood-allow.json", import.meta.url), "utf8")).accept;
const SCAN_TIMEOUT_MS = Number(process.env.DOGFOOD_SCAN_TIMEOUT_MS ?? 20 * 60_000);
const MODE = process.env.DOGFOOD_MODE ?? "compose";
if (MODE !== "compose" && MODE !== "quick-try") {
  console.error(`DOGFOOD_MODE must be compose or quick-try, not ${MODE}`);
  process.exit(2);
}
// Pinned here, not imported: the code under test can't loosen its own gate.
const QUICK_TRY_NOTE = "Quick-try mode: fine for testing. For real servers, use the compose install.";
const COMPOSE_INSTALL_URL = "https://github.com/Abdoul54/rampart#install-with-docker-compose-recommended";
const ALLOWED =
  MODE === "compose"
    ? [{ ruleId: "RP-C002", service: "socket-proxy" }]
    : ["RP-C002", "RP-C009", "RP-C010", "RP-C012", "RP-C018"].map((ruleId) => ({ ruleId, service: "rampart", note: QUICK_TRY_NOTE, link: COMPOSE_INSTALL_URL }));
const admin = { name: "Dogfood Admin", email: "dogfood@example.com", password: `dogfood-${crypto.randomUUID()}` };

let cookie = "";
async function api(path, init = {}) {
  const res = await fetch(new URL(path, base), {
    ...init,
    redirect: "manual",
    headers: { origin: base, "content-type": "application/json", ...(cookie ? { cookie } : {}), ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const set = res.headers.getSetCookie();
  if (set.length) cookie = set.map((c) => c.split(";")[0]).join("; ");
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} → ${res.status} ${text.slice(0, 300)}`);
  return json;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const fail = (msg) => {
  failures.push(msg);
  console.log(`  FAIL ${msg}`);
};
const pass = (msg) => console.log(`  ok   ${msg}`);

// 1. Health -----------------------------------------------------------------
console.log("[dogfood] health");
let health = null;
for (let i = 0; i < 60; i++) {
  health = await api("/api/health").catch(() => null);
  if (health?.checks?.ui === "up") break;
  await sleep(2000);
}
if (health?.checks?.ui === "up") pass(`API ${health.version ?? ""} up, UI ${health.checks.ui}, database ${health.checks.database}`);
else fail(`UI not up: ${JSON.stringify(health)}`);
const page = async (path) => (await fetch(new URL(path, base), { redirect: "manual" })).status;
const toSetup = await fetch(new URL("/login", base), { redirect: "manual" });
toSetup.status === 307 && toSetup.headers.get("location")?.endsWith("/setup")
  ? pass("before setup, /login sends to /setup (Next, through the API's proxy)")
  : fail(`before setup, GET /login → ${toSetup.status} ${toSetup.headers.get("location")}`);

// 2. Setup + sign in ----------------------------------------------------------
console.log("[dogfood] setup");
await api("/api/setup", { method: "POST", body: { token, ...admin } });
await api("/api/auth/sign-in/email", { method: "POST", body: { email: admin.email, password: admin.password } });
pass("admin created with the setup token and signed in");
const me = await api("/api/me");
const wantAccess = MODE === "quick-try" ? "direct-socket" : "proxy";
me.dockerAccess === wantAccess
  ? pass(`the UI is told dockerAccess=${me.dockerAccess}${MODE === "quick-try" ? " (quick-try banner)" : ""}`)
  : fail(`dockerAccess is ${me.dockerAccess}, expected ${wantAccess}`);
const loginStatus = await page("/login");
loginStatus === 200 ? pass("after setup, GET /login renders (200)") : fail(`after setup, GET /login → ${loginStatus}`);

const { environments } = await api("/api/environments");
const env = environments.find((e) => e.name === "local") ?? environments[0];
if (!env) throw new Error("no environment: Rampart didn't create 'local' from DOCKER_HOST");
pass(`environment "${env.name}" (${env.endpoint ?? "endpoint hidden"})`);
const E = `/api/environments/${env.id}`;

const { containers } = await api(`${E}/containers`);
const self = containers.find((c) => c.isSelf);
const proxy = containers.find((c) => c.service === "socket-proxy");
if (!self) throw new Error(`Rampart didn't recognise its own container among: ${containers.map((c) => c.name).join(", ")}`);
if (MODE === "compose" && !proxy) throw new Error("no socket-proxy container: is compose.yml the recommended one?");
if (MODE === "quick-try" && proxy) throw new Error("a socket-proxy container is running: quick-try mode runs Rampart alone");
pass(`own container detected: ${self.name} (${self.image})`);

// 3. Scan the images we ship --------------------------------------------------
// On a fresh data volume Rampart downloads the Trivy DB (~1 GB) after it starts,
// and a scan that runs before the DB is there fails ("Downloading the
// vulnerability database…"). Wait for the scanner as an admin would, and report
// the download's own error if it fails. (--seed-trivy-db skips the download.)
async function waitForScanner() {
  console.log("[dogfood] scanner");
  const started = Date.now();
  let said = "";
  for (;;) {
    const { scanner } = await api("/api/scanner/status");
    if (!scanner.unavailable) {
      pass(`scanner ready: Trivy ${scanner.trivy.version}, DB ${scanner.db.updatedAt} (waited ${Math.round((Date.now() - started) / 1000)} s)`);
      return;
    }
    if (scanner.trivy.error) throw new Error(`Trivy unusable: ${scanner.trivy.error}`);
    if (scanner.db.state === "error") throw new Error(`Trivy DB download failed: ${scanner.db.error}`);
    if (scanner.unavailable !== said) console.log(`  ${(said = scanner.unavailable)}`);
    if (Date.now() - started > SCAN_TIMEOUT_MS) throw new Error(`scanner not ready after ${SCAN_TIMEOUT_MS / 60_000} min: ${scanner.unavailable}`);
    await sleep(5000);
  }
}

async function scan(c) {
  console.log(`[dogfood] scanning ${c.image} (${c.imageId.slice(7, 19)})`);
  const started = Date.now();
  const { scan: requested, outcome } = await api(`${E}/vulnerabilities/images/${c.imageId}/scan`, { method: "POST" });
  console.log(`  scan ${outcome}`);
  for (;;) {
    const { image } = await api(`${E}/vulnerabilities/images/${c.imageId}`);
    const done = image.history.find((s) => s.id === requested.id && s.finishedAt);
    if (done) {
      if (done.status !== "done") throw new Error(`scan of ${c.image} ${done.status}: ${done.error}`);
      console.log(`  scanned in ${Math.round((Date.now() - started) / 1000)} s (Trivy ${done.scannerVersion}, DB ${done.dbUpdatedAt})`);
      return done;
    }
    if (Date.now() - started > SCAN_TIMEOUT_MS) throw new Error(`scan of ${c.image} didn't finish in ${SCAN_TIMEOUT_MS / 60_000} min`);
    await sleep(5000);
  }
}
const cves = (c, q) => api(`${E}/vulnerabilities/images/${c.imageId}/cves?${q}`);
const line = (v) => `${v.severity.padEnd(8)} ${v.cveId.padEnd(20)} ${v.pkgName} ${v.installedVersion} → ${v.fixedVersion ?? "no fix"} (${v.target})`;
const today = new Date().toISOString().slice(0, 10);
const DAY = 86_400_000;

// `name` is the image's entry in dogfood-allow.json: "rampart" or "socket-proxy".
// Not the compose service label: a `docker run` container (quick try) has none.
async function gateImage(c, name) {
  const label = `${name} image (${c.image})`;
  const done = await scan(c);
  console.log(`  ${done.summary?.os ?? "unknown OS"}: ${JSON.stringify(done.summary?.counts)}, fixable ${JSON.stringify(done.summary?.fixable)}`);

  // Allowlisted CVEs: accepted through the API (until the entry's expiry), so the
  // CVE list and posture both see them as accepted.
  const { vulnerabilities: fixable, repositories } = await cves(c, "severity=critical,high&fixable=true");
  for (const entry of ALLOWLIST.filter((a) => a.image === name)) {
    const match = fixable.filter((v) => v.cveId === entry.cve && v.pkgName === entry.package && v.target === entry.target);
    if (!match.length) {
      console.log(`  info allowlist entry ${entry.cve} (${entry.package}) no longer matches anything: remove it from scripts/dogfood-allow.json`);
      continue;
    }
    if (entry.expires < today) {
      fail(`allowlist entry ${entry.cve} on ${name} expired on ${entry.expires}: bump the pin or renew it with a new reason`);
      continue;
    }
    const days = Math.max(1, Math.ceil((Date.parse(`${entry.expires}T23:59:59Z`) - Date.now()) / DAY));
    for (const repository of repositories) {
      await api(`${E}/vulnerabilities/acceptances`, { method: "POST", body: { repository, cveId: entry.cve, reason: entry.reason, days } });
    }
    pass(`accepted until ${entry.expires} (scripts/dogfood-allow.json): ${line(match[0])}`);
  }

  const { vulnerabilities: open } = await cves(c, "severity=critical,high&fixable=true&accepted=false");
  if (open.length === 0) pass(`no fixable critical or high CVE in the ${label}`);
  else {
    fail(`${open.length} fixable critical/high CVE(s) in the ${label}:`);
    for (const v of open) console.log(`         ${line(v)}`);
  }
  const { vulnerabilities: unfixed } = await cves(c, "severity=critical,high&fixable=false");
  for (const v of unfixed) console.log(`  info no fix yet: ${line(v)}`);
  const { secrets } = await api(`${E}/vulnerabilities/images/${c.imageId}/secrets`);
  if (secrets.length === 0) pass(`no secrets in the ${label}`);
  else {
    fail(`${secrets.length} secret(s) in the ${label}:`);
    for (const s of secrets) console.log(`         ${s.ruleId} ${s.path}`);
  }
}
await waitForScanner();
await gateImage(self, "rampart");
if (proxy) await gateImage(proxy, "socket-proxy");

// 4. Posture ------------------------------------------------------------------
console.log("[dogfood] posture");
await sleep(10_500); // the evaluate route allows one call per 10 s per environment
await api(`${E}/posture/evaluate`, { method: "POST" });
const { findings } = await api(`${E}/posture/findings?status=open,accepted`);
const service = (f) => (f.subject.includes("/") ? f.subject.split("/").pop() : (containers.find((c) => c.name === f.subject)?.service ?? f.subject));
for (const f of findings) {
  const allowed = ALLOWED.find((a) => a.ruleId === f.ruleId && a.service === service(f));
  const text = `${f.ruleId} ${f.severity} on ${f.subject}: ${f.title}${f.exception ? ` (documented exception: ${f.exception})` : ""}`;
  if (!allowed) fail(text);
  else if (!f.exception) fail(`${text}: allowed rule, but not shown as a documented exception`);
  else if (allowed.note && (f.exception !== allowed.note || f.exceptionLink !== allowed.link)) fail(`${text}: expected the note "${allowed.note}" with ${allowed.link}, got ${f.exceptionLink}`);
  else pass(`expected: ${text}${f.exceptionLink ? ` → ${f.exceptionLink}` : ""}`);
}
// Exact in both modes: an expected finding that's missing means posture isn't judging what it should.
for (const a of ALLOWED) {
  if (!findings.some((f) => f.ruleId === a.ruleId && service(f) === a.service)) fail(`${a.ruleId} on ${a.service} not reported: is posture evaluating Rampart at all?`);
}

// 5. Policies -----------------------------------------------------------------
// A fresh install gates with baseline (warn). The built-in strict, as a dry run:
// with compose it flags nothing (the socket proxy's RP-C002 is exempt only because
// Rampart verified it: labels, the official image's digest, Rampart connects
// through it); quick-try findings are never exempt, so strict flags RP-C002.
console.log("[dogfood] policies");
const { policy: envPolicy } = await api(`${E}/policy`);
envPolicy.id === "baseline" ? pass("a fresh install gates with baseline (warn)") : fail(`the environment's policy is ${envPolicy.id}, expected baseline`);
const { dryRun } = await api(`${E}/policy/dry-run`, { method: "POST", body: { policyId: "strict" } });
const flagged = dryRun.subjects.map((s) => `${s.subject}: ${s.items.map((i) => i.ruleId).join(", ")}`);
if (MODE === "compose") {
  const pf = findings.find((f) => f.ruleId === "RP-C002" && service(f) === "socket-proxy");
  pf?.exempt ? pass("RP-C002 on socket-proxy is exempt: Rampart verified its own proxy") : fail("RP-C002 on socket-proxy isn't exempt: proxy verification failed (see the API log)");
  dryRun.counts.subjectsFlagged === 0 ? pass("strict (dry run) flags nothing") : fail(`strict (dry run) flags ${flagged.join("; ")}`);
} else {
  for (const f of findings) if (f.exempt) fail(`${f.ruleId} on ${f.subject} is exempt in quick-try mode`);
  flagged.length === 1 && flagged[0] === `${self.name}: RP-C002`
    ? pass(`strict (dry run) flags only ${flagged[0]}: quick-try isn't exempt`)
    : fail(`strict (dry run) flags ${flagged.join("; ") || "nothing"}, expected ${self.name}: RP-C002`);
}

console.log(failures.length ? `[dogfood] FAILED: ${failures.length} problem(s)` : "[dogfood] passed");
process.exit(failures.length ? 1 : 0);
