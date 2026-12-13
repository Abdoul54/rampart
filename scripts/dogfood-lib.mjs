// Dogfood gate helpers, shared by scripts/dogfood-check.mjs (Rampart and its
// socket proxy) and scripts/dogfood-agent.mjs (the agent on a second daemon).
// Everything goes through Rampart's public API, as an admin would.
import { readFileSync } from "node:fs";

const ALLOWLIST = JSON.parse(readFileSync(new URL("./dogfood-allow.json", import.meta.url), "utf8")).accept;
export const SCAN_TIMEOUT_MS = Number(process.env.DOGFOOD_SCAN_TIMEOUT_MS ?? 20 * 60_000);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const failures = [];
export const fail = (msg) => {
  failures.push(msg);
  console.log(`  FAIL ${msg}`);
};
export const pass = (msg) => console.log(`  ok   ${msg}`);
export const info = (msg) => console.log(`  info ${msg}`);
export function finish() {
  console.log(failures.length ? `[dogfood] FAILED: ${failures.length} problem(s)` : "[dogfood] passed");
  process.exit(failures.length ? 1 : 0);
}

export class ApiError extends Error {
  constructor(message, status, json) {
    super(message);
    this.status = status;
    this.json = json;
  }
}

/** A JSON client for Rampart's API that keeps the session cookie. */
export function client(base) {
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
    if (!res.ok) throw new ApiError(`${init.method ?? "GET"} ${path} → ${res.status} ${text.slice(0, 300)}`, res.status, json);
    return json;
  }
  const signIn = (admin) => api("/api/auth/sign-in/email", { method: "POST", body: { email: admin.email, password: admin.password } });
  return { api, signIn };
}

// On a fresh data volume Rampart downloads the Trivy DB (~1 GB) after it starts,
// and a scan that runs before the DB is there fails ("Downloading the
// vulnerability database…"). Wait for the scanner as an admin would, and report
// the download's own error if it fails. (--seed-trivy-db skips the download.)
export async function waitForScanner(api) {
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

async function scan(api, E, c) {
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

const line = (v) => `${v.severity.padEnd(8)} ${v.cveId.padEnd(20)} ${v.pkgName} ${v.installedVersion} → ${v.fixedVersion ?? "no fix"} (${v.target})`;
const DAY = 86_400_000;

/**
 * Scan an image Rampart ships and fail on a fixable critical or high CVE, or any
 * secret. `name` is the image's entry in dogfood-allow.json: "rampart",
 * "socket-proxy" or "rampart-agent" (not the compose service label: a `docker
 * run` container has none). Allowlisted CVEs are accepted through the API, until
 * the entry's expiry, so the CVE list and posture both see them as accepted.
 */
export async function gateImage(api, E, c, name) {
  const label = `${name} image (${c.image})`;
  const today = new Date().toISOString().slice(0, 10);
  const cves = (q) => api(`${E}/vulnerabilities/images/${c.imageId}/cves?${q}`);
  const done = await scan(api, E, c);
  console.log(`  ${done.summary?.os ?? "unknown OS"}: ${JSON.stringify(done.summary?.counts)}, fixable ${JSON.stringify(done.summary?.fixable)}`);

  const { vulnerabilities: fixable, repositories } = await cves("severity=critical,high&fixable=true");
  for (const entry of ALLOWLIST.filter((a) => a.image === name)) {
    const match = fixable.filter((v) => v.cveId === entry.cve && v.pkgName === entry.package && v.target === entry.target);
    if (!match.length) {
      info(`allowlist entry ${entry.cve} (${entry.package}) no longer matches anything: remove it from scripts/dogfood-allow.json`);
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

  const { vulnerabilities: open } = await cves("severity=critical,high&fixable=true&accepted=false");
  if (open.length === 0) pass(`no fixable critical or high CVE in the ${label}`);
  else {
    fail(`${open.length} fixable critical/high CVE(s) in the ${label}:`);
    for (const v of open) console.log(`         ${line(v)}`);
  }
  const { vulnerabilities: unfixed } = await cves("severity=critical,high&fixable=false");
  for (const v of unfixed) info(`no fix yet: ${line(v)}`);
  const { secrets } = await api(`${E}/vulnerabilities/images/${c.imageId}/secrets`);
  if (secrets.length === 0) pass(`no secrets in the ${label}`);
  else {
    fail(`${secrets.length} secret(s) in the ${label}:`);
    for (const s of secrets) console.log(`         ${s.ruleId} ${s.path}`);
  }
}
