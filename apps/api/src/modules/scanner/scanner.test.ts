import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq, schema } from "@rampart/db";
import type { Role } from "@rampart/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "../../test/docker-frames.ts";
import { createHarness, FakeEngine, onlineDocker } from "../../test/harness.ts";
import { FAKE_TOKEN, fixture, parsedFixture } from "../../test/trivy-fixtures.ts";
import { DETAIL_SCANS_KEPT } from "./service.ts";
import { TrivyError } from "./trivy.ts";

// Integration suite: each test signs in 4 users (real scrypt, ~100 ms of CPU each)
// and drives a fake Docker engine. That is fine alone, but exceeds vitest's 5 s
// default when turbo runs lint and type-checks alongside. Only this file is raised.
vi.setConfig({ testTimeout: 15_000 });

const SOCK = "unix:///var/run/a.sock";
const OTHER = "unix:///var/run/b.sock";

type Grant = { role: Role; env?: "a" | "b" };
const ROLES = {
  admin: [{ role: "admin" }],
  op: [{ role: "operator" }],
  viewer: [{ role: "viewer" }],
  opB: [{ role: "operator", env: "b" }],
} satisfies Record<string, Grant[]>;
const json = async (res: Response) => (await res.json()) as Record<string, any>;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function setup(opts: Parameters<typeof createHarness>[0] = {}) {
  const h = createHarness(opts);
  cleanups.push(() => h.scanner.stop());
  const engine = new FakeEngine();
  const engineB = new FakeEngine();
  h.docker.set(SOCK, onlineDocker({}, engine));
  h.docker.set(OTHER, onlineDocker({}, engineB));
  const a = h.environments.create({ name: "alpha", endpoint: SOCK });
  const b = h.environments.create({ name: "bravo", endpoint: OTHER });
  await h.monitor.checkAll();
  const envs = { a: a.id, b: b.id };
  const cookie: Record<string, string> = {};
  const userId: Record<string, string> = {};
  for (const [name, grants] of Object.entries(ROLES)) {
    const u = await h.createUser(`${name}@example.com`, grants.map((g: Grant) => ({ role: g.role, ...(g.env ? { environmentId: envs[g.env] } : {}) })));
    userId[name] = (u as { id: string }).id;
    cookie[name] = (await h.login(`${name}@example.com`)).cookie;
  }
  const res = engine.resources;
  const old = res.addImage({ tags: ["alpine:3.10.0"], digests: [`alpine@sha256:${"a".repeat(64)}`], size: 5_000_000 });
  const leaky = res.addImage({ tags: ["e2e/leaky:1"], size: 4_000_000 });
  const clean = res.addImage({ tags: ["busybox:1"], size: 1_000_000 });
  engine.add({ name: "web", imageId: old, image: "alpine:3.10.0" });
  engine.add({ name: "leaky", imageId: leaky, image: "e2e/leaky:1", state: "exited" });
  // Raw Trivy JSON, parsed like the real runner: the leaky report carries the token.
  h.trivy.reports.set(old, fixture("trivy-alpine-3.10.0", "__INPUT__"));
  h.trivy.reports.set(leaky, fixture("trivy-leaky", "__INPUT__"));
  const req = (who: string, path: string, init: { method?: string; json?: unknown } = {}, env = a.id) =>
    h.request(h.app, `/api/environments/${env}${path}`, { ...init, cookie: cookie[who] });
  const scans = (imageId: string) => h.db.select().from(schema.scans).where(eq(schema.scans.imageId, imageId)).all();
  const idle = () => waitFor(() => h.scanner.queue.size.running === 0 && h.scanner.queue.size.waiting === 0, 3000, "the scan queue to drain");
  const scanNow = async (imageId: string, who = "op") => {
    const r = await req(who, `/vulnerabilities/images/${imageId}/scan`, { method: "POST" });
    expect(r.status).toBeLessThan(300);
    await idle();
    return json(r);
  };
  const list = async (who = "viewer", env = a.id) => json(await req(who, "/vulnerabilities", {}, env));
  const row = async (imageId: string, env = a.id) => ((await list("viewer", env)).images as Record<string, any>[]).find((i) => i.id === imageId);
  const hold = () => {
    let open = () => {};
    h.trivy.gate = new Promise<void>((r) => (open = r));
    return () => {
      h.trivy.gate = null;
      open();
    };
  };
  return { h, engine, engineB, res, a, b, cookie, userId, req, scans, idle, scanNow, list, row, hold, ids: { old, leaky, clean } };
}

describe("scanning", () => {
  it("scan now: exports the image, runs Trivy on the tar, stores counts and cleans up the temp dir", async () => {
    const { h, a, ids, req, idle, row, list } = await setup();
    expect(await row(ids.old))?.toMatchObject({ status: "not_scanned", counts: null, containers: 1, runningContainers: 1, tags: ["alpine:3.10.0"] });

    const r = await req("op", `/vulnerabilities/images/${ids.old}/scan`, { method: "POST" });
    expect(r.status).toBe(202);
    expect((await json(r)).outcome).toBe("queued");
    await idle();

    expect(await row(ids.old))?.toMatchObject({
      status: "done",
      counts: { critical: 3, high: 9, medium: 14, low: 4, unknown: 0 },
      fixable: 30,
      accepted: 0,
      secrets: 0,
      worst: "critical",
      repositories: ["docker.io/library/alpine"],
      stale: false,
    });
    // Trivy read Rampart's export of exactly this image, from a scan-* dir that's gone now.
    const call = h.trivy.calls[0];
    expect(call?.tar).toBe(`fake-tar:${ids.old}`);
    expect(call?.tarPath).toMatch(/\/tmp\/scan-[A-Za-z0-9]+\/image\.tar$/);
    expect(existsSync(call?.tarPath ?? "")).toBe(false);
    expect(readdirSync(join(h.scanDir, "tmp"))).toEqual([]);
    // In-use critical CVEs: distinct ids, and how many images have them.
    expect((await list()).critical).toEqual({ count: 2, images: 1 });

    const detail = await json(await req("viewer", `/vulnerabilities/images/${ids.old}`));
    expect(detail.image.history).toHaveLength(1);
    expect(detail.image.latest).toMatchObject({ status: "done", trigger: "manual", scannerVersion: "0.77.0", dbUpdatedAt: "2026-12-01T06:00:00.000Z", requestedBy: { name: "op" } });
    expect(detail.image.containers).toEqual([{ id: expect.any(String), name: "web", state: "running" }]);
    void a;
  });

  it("lists CVEs with filters and advisory links built from the id only", async () => {
    const { ids, req, scanNow } = await setup();
    await scanNow(ids.old);
    const all = (await json(await req("viewer", `/vulnerabilities/images/${ids.old}/cves`))).vulnerabilities as Record<string, any>[];
    expect(all).toHaveLength(30);
    expect(all[0]?.severity).toBe("critical");
    expect(all.find((v) => v.pkgName === "apk-tools" && v.severity === "critical")).toMatchObject({
      cveId: "CVE-2021-36159",
      installedVersion: "2.10.4-r1",
      fixedVersion: "2.10.7-r0",
      target: "alpine 3.10.0",
      advisoryUrl: "https://nvd.nist.gov/vuln/detail/CVE-2021-36159",
      acceptance: null,
    });
    const crit = (await json(await req("viewer", `/vulnerabilities/images/${ids.old}/cves?severity=critical`))).vulnerabilities as unknown[];
    expect(crit).toHaveLength(3);
    const musl = (await json(await req("viewer", `/vulnerabilities/images/${ids.old}/cves?pkg=MUSL&severity=critical,high`))).vulnerabilities as Record<string, any>[];
    expect(musl.every((v) => v.pkgName.startsWith("musl"))).toBe(true);
    expect((await json(await req("viewer", `/vulnerabilities/images/${ids.old}/cves?fixable=false`))).vulnerabilities).toEqual([]);
    expect((await req("viewer", `/vulnerabilities/images/${ids.old}/cves?severity=nope`)).status).toBe(400);
    expect((await req("viewer", "/vulnerabilities/images/not-an-id/cves")).status).toBe(400);

    const hits = await json(await req("viewer", "/vulnerabilities/cves/CVE-2019-14697"));
    expect(hits.images).toEqual([{ imageId: ids.old, tags: ["alpine:3.10.0"], severity: "critical", pkgName: expect.stringMatching(/^musl/), accepted: false }]);
    expect((await req("viewer", "/vulnerabilities/cves/<script>")).status).toBe(400);
  });

  it("images that arrive together are each scanned under their own name", async () => {
    const { h, engine, res, scans, idle } = await setup();
    await h.scanner.syncEnvironments();
    await waitFor(() => engine.eventStreams.size > 0);
    const pulled = res.addImage({ tags: ["redis:8"], size: 1_000_000 });
    const committed = res.addImage({ tags: ["shop-app:1"], size: 1_000_000 });
    // A pull's event has the tag; an image that was committed or loaded, its id.
    engine.emitEvent("pull", "redis:8");
    engine.emitEvent("tag", committed);
    await waitFor(() => scans(pulled).length === 1 && scans(committed).length === 1, 4000, "both to be queued");
    await idle();
    expect(scans(pulled)[0]?.imageRef).toBe("redis:8");
    expect(scans(committed)[0]?.imageRef).toBe("shop-app:1");
  });

  it("dedupes by image id: a second request joins the queued or running scan", async () => {
    const { h, a, ids, req, scans, idle, hold } = await setup();
    const release = hold();
    const first = await json(await req("op", `/vulnerabilities/images/${ids.old}/scan`, { method: "POST" }));
    await waitFor(() => h.trivy.running === 1);
    const second = await req("admin", `/vulnerabilities/images/${ids.old}/scan`, { method: "POST" });
    expect(second.status).toBe(200);
    const body = await json(second);
    expect(body.outcome).toBe("already_queued");
    expect(body.scan.id).toBe(first.scan.id);
    // Events and the sweep join it too.
    expect(h.scanner.request(a.id, ids.old, "event").outcome).toBe("already_queued");
    release();
    await idle();
    expect(scans(ids.old)).toHaveLength(1);
    expect(h.trivy.calls).toHaveLength(1);
  });

  it("runs at most `concurrency` scans at once", async () => {
    const { h, a, ids, idle, hold } = await setup({ scanConcurrency: 2 });
    const release = hold();
    for (const id of [ids.old, ids.leaky, ids.clean]) h.scanner.request(a.id, id, "manual", { force: true });
    await waitFor(() => h.trivy.running === 2);
    expect(h.scanner.queue.size).toEqual({ waiting: 1, running: 2 });
    const status = await h.scanner.status();
    expect(status.queue.running).toHaveLength(2);
    expect(status.queue.queued.map((q) => q.imageId)).toEqual([ids.clean]);
    release();
    await idle();
    expect(h.trivy.maxRunning).toBe(2);
    expect(h.trivy.calls).toHaveLength(3);
  });

  describe("on an agent's host (the export crosses its tunnel)", () => {
    const asAgent = (h: ReturnType<typeof createHarness>, envId: string) => {
      h.db.update(schema.environments).set({ type: "agent" }).where(eq(schema.environments.id, envId)).run();
      h.scanner.agentLink = () => h; // connected
    };

    it("exports one image per agent at a time, while local scans use the other slots", async () => {
      const { h, a, b, engineB, ids, idle, hold } = await setup({ scanConcurrency: 3 });
      asAgent(h, b.id);
      const remote = [engineB.resources.addImage({ tags: ["edge/one:1"], size: 1_000 }), engineB.resources.addImage({ tags: ["edge/two:1"], size: 1_000 })];
      const release = hold();
      for (const id of remote) h.scanner.request(b.id, id, "manual", { force: true });
      h.scanner.request(a.id, ids.old, "manual", { force: true });
      await waitFor(() => h.trivy.running === 2);
      expect(h.scanner.queue.runningKeys().sort()).toEqual([remote[0], ids.old].sort());
      expect(h.scanner.queue.waitingKeys()).toEqual([remote[1]]);
      release();
      await idle();
      expect(h.trivy.calls).toHaveLength(3);
    });

    it("puts its automatic scans in the low lane; a manual or pull-triggered scan keeps its place", async () => {
      const { h, a, b, engineB, ids, idle, hold } = await setup({ scanConcurrency: 1 });
      asAgent(h, b.id);
      const swept = engineB.resources.addImage({ tags: ["edge/swept:1"], size: 1_000 });
      const pulled = engineB.resources.addImage({ tags: ["edge/pulled:1"], size: 1_000 });
      const release = hold();
      h.scanner.request(a.id, ids.clean, "manual", { force: true });
      await waitFor(() => h.trivy.running === 1);
      h.scanner.request(b.id, swept, "sweep", { force: true });
      h.scanner.request(a.id, ids.old, "sweep", { force: true });
      h.scanner.request(b.id, pulled, "pull", { force: true });
      expect(h.scanner.queue.waitingKeys()).toEqual([pulled, ids.old, swept]);
      release();
      await idle();
    });

    it("refuses an image over SCAN_AGENT_MAX_MB before exporting it", async () => {
      const { h, b, engineB, idle } = await setup({ scanAgentMaxBytes: 2 * 1024 ** 2 });
      asAgent(h, b.id);
      const big = engineB.resources.addImage({ tags: ["edge/big:1"], size: 3 * 1024 ** 2 });
      h.scanner.request(b.id, big, "manual", { force: true });
      await idle();
      const [scan] = h.db.select().from(schema.scans).where(eq(schema.scans.imageId, big)).all();
      expect(scan).toMatchObject({ status: "failed" });
      expect(scan?.error).toContain("too large to export over the agent's tunnel (about 3 MiB, the cap is 2 MiB)");
      expect(scan?.error).toContain("SCAN_AGENT_MAX_MB");
      expect(h.trivy.calls).toEqual([]);
    });
  });

  it("times out a scan, marks it failed and still removes the temp files", async () => {
    const { h, ids, scanNow, row, hold } = await setup({ scanTimeoutMs: 150 });
    const release = hold();
    await scanNow(ids.old);
    release();
    expect(await row(ids.old))?.toMatchObject({ status: "failed", error: "Timed out after 1 s", counts: null });
    expect(readdirSync(join(h.scanDir, "tmp"))).toEqual([]);
  });

  it("never rescans the same image on the same DB unless forced; a newer DB makes it stale", async () => {
    const { h, a, ids, scanNow, scans, row } = await setup();
    await scanNow(ids.old);
    expect(h.scanner.request(a.id, ids.old, "event").outcome).toBe("current");
    expect(h.scanner.request(a.id, ids.old, "sweep").outcome).toBe("current");
    expect(scans(ids.old)).toHaveLength(1);

    h.trivy.nextDb = "2026-12-02T06:00:00Z";
    await h.trivy.downloadDb("db");
    await h.scanner.refreshVersion(true);
    expect((await row(ids.old))?.stale).toBe(true);
    // The sweep picks up in-use images scanned on an older DB (and never-scanned ones).
    expect(await h.scanner.sweep()).toBe(2);
    await waitFor(() => h.scanner.queue.size.running === 0 && h.scanner.queue.size.waiting === 0);
    expect(scans(ids.old).map((s) => s.trigger).sort()).toEqual(["manual", "sweep"]);
    expect((await row(ids.old))?.stale).toBe(false);
  });

  it("keeps detail rows for the newest scans only; older scans keep their summary", async () => {
    const { h, ids, scanNow, scans } = await setup();
    for (let i = 0; i < DETAIL_SCANS_KEPT + 1; i++) {
      h.clock.now += 60_000;
      await scanNow(ids.old);
    }
    const rows = scans(ids.old).sort((x, y) => (x.finishedAt?.getTime() ?? 0) - (y.finishedAt?.getTime() ?? 0));
    expect(rows).toHaveLength(DETAIL_SCANS_KEPT + 1);
    const vulnCount = (scanId: string) => h.db.select().from(schema.vulnerabilities).where(eq(schema.vulnerabilities.scanId, scanId)).all().length;
    expect(vulnCount(rows[0]?.id ?? "")).toBe(0);
    expect(rows[0]?.summary?.counts?.critical).toBe(3);
    for (const r of rows.slice(1)) expect(vulnCount(r.id)).toBe(30);
  });

  it("explains a socket proxy that refuses image export", async () => {
    const { res, ids, scanNow, row } = await setup();
    res.exportStatus = 403;
    await scanNow(ids.old);
    expect(await row(ids.old))?.toMatchObject({ status: "failed", error: expect.stringContaining("IMAGES=1") });
  });

  it("an image removed before its scan runs fails with a clear message", async () => {
    const { h, a, ids, res, idle, row, hold } = await setup();
    const release = hold();
    h.scanner.request(a.id, ids.old, "manual", { force: true });
    h.scanner.request(a.id, ids.clean, "manual", { force: true });
    await waitFor(() => h.trivy.running === 2);
    h.scanner.request(a.id, ids.leaky, "manual", { force: true });
    res.images.delete(ids.leaky);
    release();
    await idle();
    const failed = h.db.select().from(schema.scans).where(eq(schema.scans.imageId, ids.leaky)).get();
    expect(failed).toMatchObject({ status: "failed", error: "The image is no longer on this host" });
    expect((await row(ids.old))?.status).toBe("done");
  });

  it("fetches the Java DB on first need, then retries the scan", async () => {
    const { h, ids, scanNow, row } = await setup();
    h.trivy.failures.push(new TrivyError("java_db_missing", "The first run cannot skip downloading Java DB"));
    await scanNow(ids.old);
    expect(h.trivy.downloads).toEqual(["java"]);
    expect((await row(ids.old))?.status).toBe("done");
    const status = await h.scanner.status();
    expect(status.javaDb).toMatchObject({ needed: true, state: "ok" });
  });

  it("a pull through Rampart queues a scan of the pulled image first", async () => {
    const { h, a, req, idle, res } = await setup();
    const pull = await req("op", "/images/pull", { method: "POST", json: { ref: "nginx:1.28" } });
    expect(pull.status).toBe(202);
    const jobId = (await json(pull)).job.id as string;
    await waitFor(() => h.images.jobs.get(jobId)?.job.status === "succeeded");
    const pulled = [...res.images.values()].find((i) => i.tags?.includes("docker.io/library/nginx:1.28") || i.tags?.includes("nginx:1.28"));
    await waitFor(() => h.db.select().from(schema.scans).all().some((s) => s.imageId === pulled?.id));
    await idle();
    const scan = h.db.select().from(schema.scans).where(eq(schema.scans.imageId, pulled?.id ?? "")).get();
    expect(scan).toMatchObject({ trigger: "pull", status: "done", environmentId: a.id });
  });
});

describe("startup and the initial scan", () => {
  it("queues unscanned in-use images at low priority, reports progress, and lets manual scans past", async () => {
    const { h, a, ids, list, idle, hold, scans } = await setup({ scanConcurrency: 2 });
    const release = hold();
    expect(await h.scanner.queueInitial(a.id)).toEqual({ total: 2, done: 0 });
    // One initial scan at a time.
    await waitFor(() => h.trivy.running === 1);
    expect(h.scanner.queue.size).toEqual({ waiting: 1, running: 1 });
    expect((await list()).initial).toEqual({ total: 2, done: 0 });
    // A manual scan takes the free slot right away.
    h.scanner.request(a.id, ids.clean, "manual", { force: true });
    await waitFor(() => h.trivy.running === 2);
    release();
    await idle();
    expect((await list()).initial).toBeNull();
    expect(scans(ids.old)[0]?.trigger).toBe("initial");
    expect(scans(ids.clean)[0]?.trigger).toBe("manual");
    // Already scanned: nothing more to do.
    expect(await h.scanner.queueInitial(a.id)).toBeNull();
  });

  it("recovers after a restart: interrupted scans fail, queued ones run, stale temp dirs go", async () => {
    const { h, a, ids, idle, scans } = await setup();
    const at = new Date(h.clock.now);
    const base = { environmentId: a.id, imageRef: null, repositories: [], repoDigests: [], scanner: "trivy" as const, scannerVersion: null, dbUpdatedAt: null, requestedBy: null, queuedAt: at, startedAt: null, finishedAt: null, error: null, lostConnections: 0, summary: null };
    h.db.insert(schema.scans).values({ ...base, id: "11111111-1111-4111-8111-111111111111", imageId: ids.old, status: "scanning", trigger: "manual", startedAt: at }).run();
    h.db.insert(schema.scans).values({ ...base, id: "22222222-2222-4222-8222-222222222222", imageId: ids.leaky, status: "queued", trigger: "event" }).run();
    const tmp = join(h.scanDir, "tmp");
    mkdirSync(join(tmp, "scan-Stale1"), { recursive: true });
    writeFileSync(join(tmp, "scan-Stale1", "image.tar"), "x");
    writeFileSync(join(tmp, "keep.txt"), "not ours");

    await h.scanner.start({ firstDelayMs: 1_000_000_000, syncMs: 1_000_000_000 });
    await idle();
    expect(scans(ids.old)[0]).toMatchObject({ status: "failed", error: expect.stringContaining("restarted") });
    expect(scans(ids.leaky)[0]).toMatchObject({ status: "done" });
    expect(readdirSync(tmp)).toEqual(["keep.txt"]);
  });

  it("on a fresh start the initial scan, not the first daily sweep, claims never-scanned images", async () => {
    const { h, ids, scans } = await setup();
    await h.scanner.start({ firstDelayMs: 0, syncMs: 1_000_000_000 });
    await waitFor(() => scans(ids.old)[0]?.status === "done" && scans(ids.leaky)[0]?.status === "done");
    expect(scans(ids.old).map((s) => s.trigger)).toEqual(["initial"]);
    expect(scans(ids.leaky).map((s) => s.trigger)).toEqual(["initial"]);
  });

  it("a scan cut short by shutdown goes back to the queue", async () => {
    const { h, a, ids, scans, hold } = await setup();
    hold();
    h.scanner.request(a.id, ids.old, "manual", { force: true });
    await waitFor(() => h.trivy.running === 1);
    await h.scanner.stop();
    expect(scans(ids.old)[0]?.status).toBe("queued");
    expect(readdirSync(join(h.scanDir, "tmp"))).toEqual([]);
  });
});

describe("the vulnerability database", () => {
  it("shows a clear status when the DB can't be downloaded, and scans fail with that reason", async () => {
    const { h, ids, scanNow, row, list } = await setup();
    h.trivy.db = null;
    h.trivy.downloadError = "Fatal error: init error: DB error: failed to download vulnerability DB: dial tcp: lookup ghcr.io: no such host";
    await h.scanner.updateDb({ manual: false });

    const status = (await json(await h.request(h.app, "/api/scanner/status", { cookie: (await h.login("viewer@example.com")).cookie }))).scanner;
    expect(status.db).toMatchObject({ state: "error", updatedAt: null, error: expect.stringContaining("no such host") });
    expect(status.unavailable).toMatch(/^Vulnerability database unavailable: .*no such host/);
    expect(status.trivy).toMatchObject({ installed: true, version: "0.77.0", expectedVersion: "0.77.0" });
    expect((await list()).unavailable).toBe(status.unavailable);

    await scanNow(ids.old);
    expect(await row(ids.old))?.toMatchObject({ status: "failed", error: expect.stringContaining("no such host") });

    // One system audit row for the failure (not one per retry).
    await h.scanner.updateDb({ manual: false });
    const dbRows = h.auditRows().filter((r) => r.action === "scanner.db_update");
    expect(dbRows).toHaveLength(1);
    expect(dbRows[0]).toMatchObject({ userId: null, targetRef: "trivy-db" });
    expect(dbRows[0]?.metadata).toMatchObject({ actor: "system", outcome: "error" });
  });

  it("an operator can update the DB now (audited); a viewer can't", async () => {
    const { h, cookie } = await setup();
    h.trivy.downloadError = "no route to host";
    expect((await h.request(h.app, "/api/scanner/db/update", { method: "POST", cookie: cookie.viewer })).status).toBe(403);
    expect((await h.request(h.app, "/api/scanner/db/update", { method: "POST", cookie: cookie.op })).status).toBe(502);
    h.trivy.downloadError = null;
    h.trivy.nextDb = "2026-12-02T06:00:00Z";
    h.clock.now += 120_000;
    const ok = await h.request(h.app, "/api/scanner/db/update", { method: "POST", cookie: cookie.op });
    expect(ok.status).toBe(200);
    expect((await json(ok)).scanner.db).toMatchObject({ state: "ok", updatedAt: "2026-12-02T06:00:00.000Z", error: null });
    const rows = h.auditRows().filter((r) => r.action === "scanner.db_update");
    // The refused viewer, the failed download, the update.
    expect(rows.map((r) => r.metadata?.outcome)).toEqual(["failure", "failure", "success"]);
    expect(rows.every((r) => r.userId !== null)).toBe(true);
  });

  it("reports a missing Trivy binary", async () => {
    const { h } = await setup();
    h.trivy.installed = false;
    await h.scanner.refreshVersion(true);
    const status = await h.scanner.status();
    expect(status.trivy).toMatchObject({ installed: false, version: null, error: expect.stringContaining("install-trivy.sh") });
    expect(status.unavailable).toContain("isn't installed");
  });
});

describe("secrets in images", () => {
  it("stores and returns where a secret is, never the secret itself", async () => {
    const { h, a, ids, req, scanNow, row, list } = await setup();
    await scanNow(ids.leaky);
    expect(await row(ids.leaky))?.toMatchObject({ status: "done", secrets: 1, worst: "critical" });
    const secrets = (await json(await req("viewer", `/vulnerabilities/images/${ids.leaky}/secrets`))).secrets;
    expect(secrets).toEqual([
      { id: expect.any(String), path: "/app/config.env", layer: expect.stringMatching(/^sha256:/), ruleId: "github-pat", category: "GitHub", title: "GitHub Personal Access Token", severity: "critical" },
    ]);
    await h.evaluator.evaluate(a.id);

    // Not in any table...
    const sqlite = h.db.$client;
    const tables = (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    for (const t of tables) {
      const dump = JSON.stringify(sqlite.prepare(`SELECT * FROM "${t}"`).all());
      expect(dump, t).not.toContain(FAKE_TOKEN);
      expect(dump, t).not.toContain("GITHUB_TOKEN=");
    }
    // ...nor in any response.
    const bodies = await Promise.all(
      [
        "/vulnerabilities",
        `/vulnerabilities/images/${ids.leaky}`,
        `/vulnerabilities/images/${ids.leaky}/cves`,
        `/vulnerabilities/images/${ids.leaky}/secrets`,
        "/vulnerabilities/summary",
        "/posture/findings",
      ].map(async (p) => (await req("admin", p)).text()),
    );
    bodies.push(await (await h.request(h.app, "/api/audit", { cookie: (await h.login("admin@example.com")).cookie })).text());
    for (const body of bodies) expect(body).not.toContain(FAKE_TOKEN);
    void list;
  });
});

describe("accepting a CVE", () => {
  const ALPINE = "docker.io/library/alpine";
  const accept = { repository: ALPINE, cveId: "CVE-2021-36159", reason: "apk-tools isn't run in production containers", days: 30 };

  it("admin only, needs a scanned image with that CVE, audited", async () => {
    const { h, ids, req, scanNow } = await setup();
    expect((await req("admin", "/vulnerabilities/acceptances", { method: "POST", json: accept })).status).toBe(404);
    await scanNow(ids.old);
    expect((await req("op", "/vulnerabilities/acceptances", { method: "POST", json: accept })).status).toBe(403);
    expect((await req("viewer", "/vulnerabilities/acceptances", { method: "POST", json: accept })).status).toBe(403);
    expect((await req("admin", "/vulnerabilities/acceptances", { method: "POST", json: { ...accept, reason: "short" } })).status).toBe(400);
    expect((await req("admin", "/vulnerabilities/acceptances", { method: "POST", json: { ...accept, cveId: "CVE-1999-0001" } })).status).toBe(404);
    const ok = await req("admin", "/vulnerabilities/acceptances", { method: "POST", json: accept });
    expect(ok.status).toBe(201);
    const acceptance = (await json(ok)).acceptance;
    expect(acceptance).toMatchObject({ repository: ALPINE, cveId: "CVE-2021-36159", acceptedBy: { name: "admin" }, acceptedUntil: "2026-12-31T12:00:00.000Z", endedAt: null });

    const audit = h.auditRows().filter((r) => r.action === "scans.accept");
    // Every attempt is recorded, refused ones included.
    expect(audit).toHaveLength(6);
    expect(audit.filter((r) => r.metadata?.outcome === "failure")).toHaveLength(5);
    const success = audit.find((r) => r.metadata?.outcome === "success");
    expect(success).toMatchObject({ targetType: "cve", targetRef: `${ALPINE} CVE-2021-36159` });
    expect(success?.metadata).toMatchObject({ reason: accept.reason, days: 30, acceptanceId: acceptance.id });
  });

  it("applies to every tag of the repository in that environment, not elsewhere; revoking restores the counts", async () => {
    const { h, a, b, ids, res, engine, engineB, req, scanNow, row, list } = await setup();
    await scanNow(ids.old);
    await req("admin", "/vulnerabilities/acceptances", { method: "POST", json: accept });
    expect((await row(ids.old))?.counts?.critical).toBe(2);
    expect((await row(ids.old))?.accepted).toBe(1);

    // A new tag of the same repository, with the same CVE: still accepted.
    const next = res.addImage({ tags: ["alpine:3.10.1"], size: 5_000_000 });
    engine.add({ name: "web2", imageId: next, image: "alpine:3.10.1" });
    h.trivy.reports.set(next, parsedFixture("trivy-alpine-3.10.0"));
    await scanNow(next);
    expect(await row(next))?.toMatchObject({ counts: { critical: 2 }, accepted: 1 });
    expect((await list()).critical).toEqual({ count: 1, images: 2 });
    const cves = (await json(await req("viewer", `/vulnerabilities/images/${next}/cves?accepted=true`))).vulnerabilities as Record<string, any>[];
    expect(cves).toHaveLength(1);
    expect(cves[0]).toMatchObject({ cveId: "CVE-2021-36159", acceptance: { reason: accept.reason } });

    // The same image in another environment reuses the scan, without env a's acceptance.
    const resB = engineB.resources;
    resB.addImage({ id: ids.old, tags: ["alpine:3.10.0"], size: 5_000_000 });
    engineB.add({ name: "web", imageId: ids.old, image: "alpine:3.10.0" });
    expect(await row(ids.old, b.id))?.toMatchObject({ status: "done", counts: { critical: 3 }, accepted: 0 });
    expect(h.trivy.calls).toHaveLength(2);

    // Extending ends the old acceptance and records a new one.
    h.clock.now += 1000;
    const extended = (await json(await req("admin", "/vulnerabilities/acceptances", { method: "POST", json: { ...accept, days: 90 } }))).acceptance;
    const history = (await json(await req("viewer", "/vulnerabilities/acceptances"))).acceptances as Record<string, any>[];
    expect(history.map((x) => x.endReason)).toEqual([null, "extended"]);

    const revoke = await req("admin", `/vulnerabilities/acceptances/${extended.id}/revoke`, { method: "POST" });
    expect(revoke.status).toBe(200);
    expect((await row(next))?.counts?.critical).toBe(3);
    expect((await req("admin", `/vulnerabilities/acceptances/${extended.id}/revoke`, { method: "POST" })).status).toBe(409);
    expect((await req("op", `/vulnerabilities/acceptances/${extended.id}/revoke`, { method: "POST" })).status).toBe(403);
    expect(h.auditRows().filter((r) => r.action === "scans.revoke" && r.metadata?.outcome === "success")).toHaveLength(1);
    void a;
  });
});

describe("posture: image rules (RP-I…)", () => {
  it("scan results become findings on the containers using the image, and count toward the score", async () => {
    const { h, a, ids, req, scanNow } = await setup();
    const findings = async () => (await json(await req("viewer", "/posture/findings"))).findings as Record<string, any>[];
    const score = async () => (await json(await req("viewer", "/posture"))).posture.score as number;
    await h.evaluator.evaluate(a.id);
    // Not scanned: no image findings.
    expect((await findings()).filter((f) => f.ruleId.startsWith("RP-I"))).toEqual([]);
    const before = await score();

    await scanNow(ids.old);
    await scanNow(ids.leaky);
    await h.evaluator.evaluate(a.id);
    const image = (await findings()).filter((f) => f.ruleId.startsWith("RP-I") && f.status === "open");
    const by = (rule: string) => image.filter((f) => f.ruleId === rule).map((f) => f.subject as string);
    expect(by("RP-I001")).toEqual([expect.stringContaining("web")]);
    expect(by("RP-I003")).toEqual(expect.arrayContaining([expect.stringContaining("web")]));
    expect(by("RP-I004")).toEqual([expect.stringContaining("leaky")]);
    const i001 = image.find((f) => f.ruleId === "RP-I001");
    expect(i001).toMatchObject({ severity: "high" });
    const i004 = image.find((f) => f.ruleId === "RP-I004");
    expect(i004).toMatchObject({ severity: "critical" });
    expect(await score()).toBeLessThan(before);

    // Accepting both critical CVEs closes RP-I001.
    for (const cveId of ["CVE-2021-36159", "CVE-2019-14697"]) {
      expect((await req("admin", "/vulnerabilities/acceptances", { method: "POST", json: { repository: "docker.io/library/alpine", cveId, reason: "Mitigated: no shell access, image is replaced next sprint", days: 14 } })).status).toBe(201);
    }
    await h.evaluator.evaluate(a.id);
    expect((await findings()).filter((f) => f.ruleId === "RP-I001" && f.status === "open")).toEqual([]);
  });

  it("a container moved to an unscanned image keeps its image findings, flagged, until the scan finishes", async () => {
    const { h, a, engine, ids, req, scanNow } = await setup();
    const findings = async () => (await json(await req("viewer", "/posture/findings"))).findings as Record<string, any>[];
    const score = async () => (await json(await req("viewer", "/posture"))).posture.score as number;
    const webImage = async () => (await findings()).filter((f) => f.ruleId.startsWith("RP-I") && String(f.subject).includes("web"));
    const events = (findingId: string) => h.db.select().from(schema.findingEvents).where(eq(schema.findingEvents.findingId, findingId)).all();

    await scanNow(ids.old);
    await h.evaluator.evaluate(a.id);
    const before = await webImage();
    expect(before.map((f) => [f.ruleId, f.status, f.awaitingScan]).sort()).toEqual([
      ["RP-I001", "open", false],
      ["RP-I003", "open", false],
    ]);
    const scoreBefore = await score();

    // Recreated on a new image that hasn't been scanned yet (busybox:1).
    const [webId] = [...engine.containers.entries()].find(([, c]) => c.spec.name === "web") ?? [];
    engine.containers.delete(webId as string);
    engine.add({ name: "web", imageId: ids.clean, image: "busybox:1" });
    await h.evaluator.evaluate(a.id);
    const held = await webImage();
    expect(held.map((f) => [f.ruleId, f.status, f.awaitingScan]).sort()).toEqual([
      ["RP-I001", "open", true],
      ["RP-I003", "open", true],
    ]);
    expect(await score()).toBe(scoreBefore);
    for (const f of held) expect(events(f.id).map((e) => e.toStatus)).toEqual(["open"]);

    // The scan finishes (the scanner schedules the re-evaluation): judged on the new image.
    await scanNow(ids.clean);
    await h.evaluator.evaluate(a.id);
    const after = await webImage();
    expect(after.map((f) => [f.ruleId, f.status, f.awaitingScan]).sort()).toEqual([
      ["RP-I001", "fixed", false],
      ["RP-I003", "fixed", false],
    ]);
    // One clean open → fixed, no fixed → reopened churn.
    for (const f of after) expect(events(f.id).map((e) => e.toStatus)).toEqual(["open", "fixed"]);
    expect(await score()).toBeGreaterThan(scoreBefore);
  });
});

describe("permissions and audit", () => {
  it("scans:read for everyone in scope, scans:run for operators, automatic scans unaudited", async () => {
    const { h, a, ids, req, idle } = await setup();
    expect((await req("viewer", "/vulnerabilities")).status).toBe(200);
    expect((await req("viewer", "/vulnerabilities/summary")).status).toBe(200);
    expect((await req("opB", "/vulnerabilities")).status).toBe(403);
    expect((await req("viewer", `/vulnerabilities/images/${ids.old}/scan`, { method: "POST" })).status).toBe(403);
    expect((await req("opB", `/vulnerabilities/images/${ids.old}/scan`, { method: "POST" })).status).toBe(403);
    expect((await h.request(h.app, `/api/environments/${a.id}/vulnerabilities`)).status).toBe(401);
    expect((await req("op", `/vulnerabilities/images/${ids.old}/scan`, { method: "POST" })).status).toBe(202);
    await idle();

    const scanRows = h.auditRows().filter((r) => r.action === "scans.scan");
    expect(scanRows.map((r) => r.metadata?.outcome)).toEqual(["failure", "failure", "success"]);
    expect(scanRows[2]).toMatchObject({ targetType: "image", targetRef: ids.old, envId: a.id });
    expect(scanRows[2]?.metadata).toMatchObject({ outcome: "success", scanId: expect.any(String) });

    const count = h.auditRows().length;
    h.scanner.request(a.id, ids.leaky, "event");
    await h.scanner.queueInitial(a.id);
    await idle();
    expect(h.auditRows().length).toBe(count);
  });
});
