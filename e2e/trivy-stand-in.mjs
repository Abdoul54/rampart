#!/usr/bin/env node
// Stands in for Trivy in the browser flows (e2e/stack.sh sets TRIVY_BIN to it):
// no 60 MB database to download, and the same result every time. What it finds
// in an image is what the image's labels say:
//   rampart.e2e.secrets  "github-pat:/app/.env,private-key:/app/id_rsa"
//   rampart.e2e.slow     milliseconds the scan takes
// It answers the three calls apps/api/src/modules/scanner/trivy.ts makes. A
// flow that also plants the real files works with the real Trivy too.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The version Rampart expects, so it doesn't warn about another one. */
const VERSION = /^TRIVY_VERSION=(.+)$/m.exec(readFileSync(new URL("../scripts/trivy.lock", import.meta.url), "utf8"))[1];
const TITLES = { "github-pat": "GitHub Personal Access Token", "private-key": "Asymmetric Private Key" };

const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const cache = option("--cache-dir");
const dbFile = join(cache, "stand-in-db.json");

if (args[0] === "version") {
  const db = existsSync(dbFile) ? JSON.parse(readFileSync(dbFile, "utf8")) : undefined;
  console.log(JSON.stringify({ Version: VERSION, VulnerabilityDB: db }));
} else if (args.includes("--download-db-only") || args.includes("--download-java-db-only")) {
  mkdirSync(cache, { recursive: true });
  const at = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  writeFileSync(dbFile, JSON.stringify({ Version: 2, UpdatedAt: iso(at - 3_600_000), NextUpdate: iso(at + 86_400_000), DownloadedAt: iso(at) }));
} else {
  // The labels are in the image's config, which the exported tar holds as plain JSON.
  const tar = readFileSync(option("--input")).toString("latin1");
  const label = (name) => new RegExp(`"rampart\\.e2e\\.${name}":"([^"]*)"`).exec(tar)?.[1] ?? "";
  await new Promise((r) => setTimeout(r, Number(label("slow")) || 0));
  const secrets = label("secrets").split(",").filter(Boolean).map((s) => ({ rule: s.slice(0, s.indexOf(":")), path: s.slice(s.indexOf(":") + 1) }));
  const results = secrets.map(({ rule, path }) => ({
    Target: path,
    Class: "secret",
    Secrets: [{ RuleID: rule, Category: "e2e", Severity: "CRITICAL", Title: TITLES[rule] ?? rule }],
  }));
  console.log(JSON.stringify({ SchemaVersion: 2, Metadata: { OS: { Family: "alpine", Name: "3.22.0" } }, Results: results }));
}
