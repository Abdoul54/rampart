import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FAKE_TOKEN, fixture } from "../../test/trivy-fixtures.ts";
import { classifyTrivyError, Trivy, TRIVY_EXPECTED_VERSION, TrivyError, trivyErrorText } from "./trivy.ts";

/*
 * A stand-in `trivy` binary: a Node script that records its argv and env and
 * acts according to a `mode` file next to it (its env is Trivy's minimal env,
 * so it can't be steered through variables).
 */
const SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = path.dirname(process.argv[1]);
const args = process.argv.slice(2);
fs.writeFileSync(path.join(dir, "last.json"), JSON.stringify({ args, env: process.env, dirs: [process.env.HOME, process.env.TMPDIR].map((d) => fs.existsSync(d)) }));
const mode = fs.readFileSync(path.join(dir, "mode"), "utf8").trim();
const fail = (msg) => { process.stderr.write("2026-12-01T10:00:00Z\\tINFO\\tLoading\\n2026-12-01T10:00:01Z\\tFATAL\\t" + msg + "\\n"); process.exit(1); };
if (args[0] === "version") {
  process.stdout.write(JSON.stringify({ Version: "${TRIVY_EXPECTED_VERSION}", VulnerabilityDB: { Version: 2, UpdatedAt: "2026-12-01T06:12:00Z", NextUpdate: "2026-12-02T06:12:00Z", DownloadedAt: "2026-12-01T08:00:00Z" } }));
  process.exit(0);
}
if (mode === "ok") { process.stdout.write(fs.readFileSync(path.join(dir, "report.json"), "utf8")); process.exit(0); }
if (mode === "nodb") fail("init error: --skip-db-update cannot be specified on the first run");
if (mode === "java") fail("scan error: unable to initialize the Java DB: The first run cannot skip downloading Java DB");
if (mode === "sleep") setTimeout(() => {}, 60000);
`;

let dir: string;
let cache: string;
const mode = (m: string) => writeFileSync(join(dir, "mode"), m);
const last = () => JSON.parse(readFileSync(join(dir, "last.json"), "utf8")) as { args: string[]; env: Record<string, string>; dirs: boolean[] };
const make = (o: Partial<ConstructorParameters<typeof Trivy>[0]> = {}) =>
  new Trivy({ bin: join(dir, "trivy"), cacheDir: cache, offlineScan: true, dbRepository: null, javaDbRepository: null, timeoutMs: 10_000, ...o });
const scanArgs = (tarPath: string) => ({ tarPath, tmpDir: dir, signal: new AbortController().signal });

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "bh-trivy-"));
  cache = join(dir, "cache");
  writeFileSync(join(dir, "trivy"), SCRIPT);
  chmodSync(join(dir, "trivy"), 0o755);
  process.env.BETTER_AUTH_SECRET_FOR_TEST = "must-not-reach-trivy";
  process.env.DOCKER_HOST_FOR_TEST = "x";
});
afterAll(() => {
  delete process.env.BETTER_AUTH_SECRET_FOR_TEST;
  delete process.env.DOCKER_HOST_FOR_TEST;
});

describe("Trivy runner", () => {
  it("pins the version in scripts/trivy.lock", () => {
    const lock = readFileSync(new URL("../../../../../scripts/trivy.lock", import.meta.url), "utf8");
    expect(lock).toMatch(new RegExp(`^TRIVY_VERSION=${TRIVY_EXPECTED_VERSION.replaceAll(".", "\\.")}$`, "m"));
    expect(lock).toMatch(/^TRIVY_SHA256_Linux_64bit=[a-f0-9]{64}$/m);
  });

  it("scans an exported tar offline, in memory, without updating DBs, with a minimal env", async () => {
    const tar = join(dir, "image.tar");
    writeFileSync(join(dir, "report.json"), fixture("trivy-leaky", tar));
    mode("ok");
    const { report } = await make().scan(scanArgs(tar));
    const { args, env } = last();
    expect(args.slice(0, 3)).toEqual(["image", "--input", tar]);
    for (const flag of ["--skip-db-update", "--skip-java-db-update", "--offline-scan", "--skip-version-check", "--disable-telemetry", "--quiet"]) expect(args).toContain(flag);
    expect(args.join(" ")).toContain("--scanners vuln,secret");
    expect(args.join(" ")).toContain("--cache-backend memory");
    expect(args.join(" ")).toContain(`--cache-dir ${cache}`);
    expect(args.join(" ")).toContain("--timeout 10s");
    expect(Object.keys(env).filter((k) => !["PATH", "HOME", "TMPDIR", "LANG"].includes(k) && !/proxy|SSL_CERT/i.test(k))).toEqual([]);
    expect(env.HOME).toBe(join(cache, "home"));
    expect(env.TMPDIR).toBe(dir);
    // Parsed through the allowlist: the token Trivy printed isn't kept.
    expect(report.secrets[0]?.path).toBe("/app/config.env");
    expect(JSON.stringify(report)).not.toContain(FAKE_TOKEN);
  });

  it("drops --offline-scan when the setting is off; DB downloads use the configured repositories", async () => {
    mode("ok");
    await make({ offlineScan: false }).scan(scanArgs(join(dir, "image.tar")));
    expect(last().args).not.toContain("--offline-scan");
    mode("ok");
    await make({ dbRepository: "registry.local/trivy-db:2", javaDbRepository: "registry.local/trivy-java-db:1" }).downloadDb("db");
    expect(last().args.join(" ")).toContain("--download-db-only --db-repository registry.local/trivy-db:2");
    await make({ javaDbRepository: "registry.local/trivy-java-db:1" }).downloadDb("java");
    expect(last().args.join(" ")).toContain("--download-java-db-only --java-db-repository registry.local/trivy-java-db:1");
  });

  it("creates its HOME and TMPDIR under a fresh cache dir before a DB download", async () => {
    mode("ok");
    const fresh = join(dir, "fresh-cache");
    expect(existsSync(fresh)).toBe(false);
    await make({ cacheDir: fresh }).downloadDb("db");
    expect(last().env.TMPDIR).toBe(join(fresh, "tmp"));
    expect(last().dirs).toEqual([true, true]);
  });

  it("reads the version and DB dates", async () => {
    const v = await make().version();
    expect(v.version).toBe(TRIVY_EXPECTED_VERSION);
    expect(v.db?.updatedAt?.toISOString()).toBe("2026-12-01T06:12:00.000Z");
    expect(v.javaDb).toBeNull();
  });

  it("classifies a missing DB and a missing Java DB", async () => {
    mode("nodb");
    await expect(make().scan(scanArgs("/x.tar"))).rejects.toMatchObject({ code: "db_missing", message: expect.stringContaining("--skip-db-update cannot be specified") });
    mode("java");
    await expect(make().scan(scanArgs("/x.tar"))).rejects.toMatchObject({ code: "java_db_missing" });
  });

  it("kills a scan that runs past the timeout, and one that's aborted", async () => {
    mode("sleep");
    const started = Date.now();
    await expect(make({ timeoutMs: 300 }).scan(scanArgs("/x.tar"))).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - started).toBeLessThan(5_000);
    const ac = new AbortController();
    const p = make().scan({ tarPath: "/x.tar", tmpDir: dir, signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    await expect(p).rejects.toMatchObject({ code: "aborted" });
  });

  it("reports a missing binary clearly", async () => {
    const err = await make({ bin: join(dir, "nope") }).version().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrivyError);
    expect(err).toMatchObject({ code: "not_installed", message: expect.stringContaining("install-trivy.sh") });
    expect(existsSync(join(dir, "nope"))).toBe(false);
  });
});

describe("Trivy error text", () => {
  it("keeps the FATAL line without timestamps", () => {
    const stderr = "2026-12-01T10:00:00Z\tINFO\tNeed to update DB\n2026-12-01T10:00:01Z\tFATAL\tFatal error: init error: DB error: failed to download vulnerability DB: OCI repository error: dial tcp: lookup ghcr.io: no such host\n";
    expect(trivyErrorText(stderr)).toBe("Fatal error: init error: DB error: failed to download vulnerability DB: OCI repository error: dial tcp: lookup ghcr.io: no such host");
    expect(classifyTrivyError(stderr)).toBe("db_missing");
    expect(classifyTrivyError("FATAL something else")).toBe("failed");
    expect(trivyErrorText("")).toBe("Trivy failed without a message");
  });
});
