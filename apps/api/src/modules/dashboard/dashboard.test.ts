import { randomUUID } from "node:crypto";
import { eq, schema } from "@rampart/db";
import { addDays, type Role, scoreTrend, utcDay } from "@rampart/shared";
import { afterEach, describe, expect, it } from "vitest";
import { waitFor } from "../../test/docker-frames.ts";
import { createHarness, failingDocker, type FakeContainerSpec, FakeEngine, onlineDocker } from "../../test/harness.ts";
import { parsedFixture } from "../../test/trivy-fixtures.ts";
import { writeAudit } from "../audit/service.ts";
import { DETAIL_SCANS_KEPT } from "../scanner/service.ts";

const SOCK = "unix:///var/run/a.sock";
const OTHER = "unix:///var/run/b.sock";
const HARDENED: Omit<FakeContainerSpec, "name"> = {
  image: "nginx:1.27",
  user: "1000",
  healthcheck: ["CMD", "true"],
  hostConfig: { Memory: 268_435_456, NanoCpus: 500_000_000, ReadonlyRootfs: true, SecurityOpt: ["no-new-privileges:true"] },
};

type Grant = { role: Role; env?: "a" | "b" };
const ROLES = {
  admin: [{ role: "admin" }],
  op: [{ role: "operator" }],
  viewer: [{ role: "viewer" }],
  opB: [{ role: "operator", env: "b" }],
} satisfies Record<string, Grant[]>;
const json = async (res: Response) => (await res.json()) as Record<string, any>;
const DAY = 24 * 60 * 60 * 1000;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function setup() {
  const h = createHarness();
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
  const get = async (who: string, path: string) => h.request(h.app, `/api${path}`, { cookie: cookie[who] });
  const post = async (who: string, path: string, body?: unknown) =>
    h.request(h.app, `/api${path}`, { method: "POST", cookie: cookie[who], ...(body ? { json: body } : {}) });
  const snapshotRows = (envId: string) =>
    h.db.select().from(schema.postureSnapshots).where(eq(schema.postureSnapshots.environmentId, envId)).all().sort((x, y) => x.day.localeCompare(y.day));
  const today = () => utcDay(new Date(h.clock.now));
  const putSnapshot = (envId: string, day: string, v: { score?: number; running?: number; total?: number; criticalCves?: number | null } = {}) =>
    h.db
      .insert(schema.postureSnapshots)
      .values({
        id: randomUUID(),
        environmentId: envId,
        day,
        score: v.score ?? 70,
        grade: "C",
        criticalFindings: 1,
        highFindings: 2,
        mediumFindings: 3,
        lowFindings: 4,
        criticalCves: v.criticalCves === undefined ? 5 : v.criticalCves,
        containersRunning: v.running ?? 1,
        containersTotal: v.total ?? 2,
        createdAt: new Date(h.clock.now),
      })
      .run();
  const idle = () => waitFor(() => h.scanner.queue.size.running === 0 && h.scanner.queue.size.waiting === 0, 3000, "the scan queue to drain");
  return { h, engine, engineB, a, b, userId, get, post, snapshotRows, today, putSnapshot, idle };
}

describe("daily posture snapshots", () => {
  it("one row per environment per UTC day, written by the first evaluation, idempotent", async () => {
    const { h, engine, a, snapshotRows } = await setup();
    engine.add({ name: "web", ...HARDENED, privileged: true });
    engine.add({ name: "batch", ...HARDENED, state: "exited" });
    await h.evaluator.evaluate(a.id);

    const summary = h.posture.summary(a.id);
    const [first] = snapshotRows(a.id);
    expect(snapshotRows(a.id)).toHaveLength(1);
    expect(first).toMatchObject({
      day: "2026-12-01",
      score: summary.score,
      grade: summary.grade,
      criticalFindings: summary.counts.critical,
      highFindings: summary.counts.high,
      containersRunning: 1,
      containersTotal: 2,
      criticalCves: 0,
    });

    // More changes the same day: the day's row stays as first written.
    engine.add({ name: "worker", ...HARDENED, privileged: true });
    h.clock.now += 3 * 60 * 60 * 1000;
    await h.evaluator.evaluate(a.id);
    expect(await h.snapshots.record(a.id)).toBe(false);
    expect(snapshotRows(a.id)).toEqual([first]);

    // Next UTC day: a new row, and racing writers still leave one.
    h.clock.now += DAY;
    await Promise.all([h.evaluator.evaluate(a.id), h.snapshots.record(a.id), h.snapshots.record(a.id)]);
    expect(snapshotRows(a.id).map((r) => [r.day, r.containersRunning, r.containersTotal])).toEqual([
      ["2026-12-01", 1, 2],
      ["2026-12-02", 2, 3],
    ]);
  });

  it("no snapshot before an environment has been evaluated, and none for other environments", async () => {
    const { h, a, b, snapshotRows } = await setup();
    expect(await h.snapshots.record(a.id)).toBe(false);
    await h.evaluator.evaluate(b.id);
    expect(snapshotRows(a.id)).toEqual([]);
    expect(snapshotRows(b.id)).toHaveLength(1);
  });

  it("keeps 400 days", async () => {
    const { h, a, snapshotRows, today, putSnapshot } = await setup();
    putSnapshot(a.id, addDays(today(), -401));
    putSnapshot(a.id, addDays(today(), -400));
    putSnapshot(a.id, addDays(today(), -1));
    await h.evaluator.evaluate(a.id);
    expect(snapshotRows(a.id).map((r) => r.day)).toEqual([addDays(today(), -400), addDays(today(), -1), today()]);
  });
});

describe("trends", () => {
  it("scoreTrend compares with 7 days back (±1 day), else nothing", () => {
    const pts = (days: Record<string, number>) => Object.entries(days).map(([day, score]) => ({ day, score }));
    expect(scoreTrend(pts({ "2026-11-24": 60 }), "2026-12-01", 72)).toEqual({ delta: 12, previous: 60, since: "2026-11-24" });
    expect(scoreTrend(pts({ "2026-11-23": 80, "2026-11-25": 50 }), "2026-12-01", 72)).toEqual({ delta: -8, previous: 80, since: "2026-11-23" });
    expect(scoreTrend(pts({ "2026-11-25": 50 }), "2026-12-01", 72)).toEqual({ delta: 22, previous: 50, since: "2026-11-25" });
    expect(scoreTrend(pts({ "2026-11-21": 50, "2026-11-30": 70 }), "2026-12-01", 72)).toBeNull();
  });

  it("the trend route returns the range's snapshots, oldest first, with gaps left as gaps", async () => {
    const { a, get, today, putSnapshot } = await setup();
    for (const back of [0, 1, 3, 29, 30, 89, 90]) putSnapshot(a.id, addDays(today(), -back), { score: 100 - back });
    const t30 = (await json(await get("viewer", `/environments/${a.id}/dashboard/trend?days=30`))).trend;
    expect(t30).toMatchObject({ days: 30, from: addDays(today(), -29), to: today() });
    expect(t30.points.map((p: { day: string }) => p.day)).toEqual([29, 3, 1, 0].map((back) => addDays(today(), -back)));
    expect(t30.points[0]).toMatchObject({ score: 71, grade: "C", findings: { critical: 1, high: 2, medium: 3, low: 4 }, criticalCves: 5, containers: { running: 1, total: 2 } });
    const t90 = (await json(await get("viewer", `/environments/${a.id}/dashboard/trend?days=90`))).trend;
    expect(t90.points).toHaveLength(6);
    expect((await get("viewer", `/environments/${a.id}/dashboard/trend?days=7`)).status).toBe(400);
    expect((await get("opB", `/environments/${a.id}/dashboard/trend`)).status).toBe(403);
  });
});

describe("fleet", () => {
  it("only environments the user can read; live numbers, a trend vs 7 days ago, the last snapshot when offline", async () => {
    const { h, engine, engineB, a, b, get, today, putSnapshot } = await setup();
    engine.add({ name: "web", ...HARDENED, privileged: true });
    engineB.add({ name: "api", ...HARDENED });
    await h.evaluator.evaluate(a.id);
    await h.evaluator.evaluate(b.id);
    const scoreA = h.posture.summary(a.id).score;
    putSnapshot(a.id, addDays(today(), -7), { score: scoreA - 5 });

    const admin = (await json(await get("admin", "/fleet"))).environments as Record<string, any>[];
    expect(admin.map((r) => r.name)).toEqual(["alpha", "bravo"]);
    const rowA = admin.find((r) => r.id === a.id);
    expect(rowA).toMatchObject({
      status: "online",
      score: scoreA,
      trend: { delta: 5, previous: scoreA - 5, since: addDays(today(), -7) },
      criticalCves: 0,
      containers: { running: 1, total: 1 },
      asOf: null,
    });
    expect(rowA?.openFindings.critical).toBeGreaterThan(0);
    expect(admin.find((r) => r.id === b.id)?.trend).toBeNull();

    expect(((await json(await get("viewer", "/fleet"))).environments as unknown[]).length).toBe(2);
    expect(((await json(await get("opB", "/fleet"))).environments as Record<string, any>[]).map((r) => r.id)).toEqual([b.id]);
    expect((await h.request(h.app, "/api/fleet")).status).toBe(401);

    // b goes offline: its numbers come from the last snapshot, labelled with its day.
    h.docker.set(OTHER, failingDocker(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })));
    await h.monitor.checkAll();
    const offline = ((await json(await get("admin", "/fleet"))).environments as Record<string, any>[]).find((r) => r.id === b.id);
    const snapB = h.snapshots.latest(b.id);
    expect(offline).toMatchObject({ status: "offline", asOf: today(), score: snapB?.score, containers: { running: 1, total: 1 } });
  });
});

describe("what changed in the last 24 hours", () => {
  it("findings opened and fixed, new critical CVEs, deploys, containers: from history only", async () => {
    const { h, engine, a, userId, get, today, putSnapshot, idle } = await setup();
    const res = engine.resources;
    const known = res.addImage({ tags: ["alpine:3.10.0"], size: 5_000_000 });
    const fresh = res.addImage({ tags: ["shop/api:2"], size: 5_000_000 });
    const base = parsedFixture("trivy-alpine-3.10.0");
    h.trivy.reports.set(known, base);
    // The new image has the old image's CVEs plus one critical nobody had before.
    h.trivy.reports.set(fresh, {
      ...base,
      vulnerabilities: [
        ...base.vulnerabilities,
        { cveId: "CVE-2026-0001", pkgName: "libshop", pkgPath: null, target: "x", installedVersion: "1.0", fixedVersion: "1.1", severity: "critical", title: "New" },
      ],
    });

    // Two days ago: these findings and this scan are before the window.
    const oldId = engine.add({ name: "old", ...HARDENED, privileged: true, imageId: known });
    const goneId = engine.add({ name: "gone", ...HARDENED, privileged: true });
    h.scanner.request(a.id, known, "manual", { force: true });
    await idle();
    await h.evaluator.evaluate(a.id);
    h.clock.now += 2 * DAY;
    putSnapshot(a.id, addDays(today(), -1), { running: 2, total: 2 });

    // In the window: old fixed, gone removed, fresh added on a new image.
    const spec = engine.containers.get(oldId)?.spec;
    if (spec) spec.privileged = false;
    engine.containers.delete(goneId);
    engine.add({ name: "fresh", ...HARDENED, privileged: true, imageId: fresh });
    h.scanner.request(a.id, fresh, "manual", { force: true });
    await idle();
    await h.evaluator.evaluate(a.id);
    const now = new Date(h.clock.now);
    const audit = (action: string, metadata: Record<string, unknown>, targetRef: string | null = null) =>
      writeAudit(h.db, { action, userId: userId.admin ?? null, targetType: null, targetRef, envId: a.id, ip: null, metadata }, now);
    audit("containers.remove", { status: 200, name: "gone" }, goneId);
    audit("stacks.job_finished", { kind: "deploy", name: "shop", outcome: "success" });
    audit("stacks.job_finished", { kind: "redeploy", name: "shop", outcome: "error" });
    audit("stacks.job_finished", { kind: "pull", name: "shop", outcome: "success" });
    audit("stacks.create", { status: 201, name: "blog" });
    audit("stacks.delete", { status: 403, name: "blog" });
    // Outside the window: ignored.
    writeAudit(h.db, { action: "stacks.job_finished", userId: null, targetType: null, targetRef: null, envId: a.id, ip: null, metadata: { kind: "deploy", name: "ancient", outcome: "success" } }, new Date(h.clock.now - 2 * DAY));

    const changes = (await json(await get("admin", `/environments/${a.id}/dashboard/changes`))).changes;
    expect(changes.until).toBe(now.toISOString());
    const subjects = (list: { subject: string; ruleId: string }[]) => list.map((f) => `${f.ruleId} ${f.subject}`);
    expect(subjects(changes.findings.opened)).toContain("RP-C001 fresh");
    expect(subjects(changes.findings.opened).some((s: string) => s.endsWith(" old") || s.endsWith(" gone"))).toBe(false);
    expect(subjects(changes.findings.fixed)).toContain("RP-C001 old");
    expect(changes.findings.openedCount).toBe(changes.findings.opened.length);
    expect(changes.cves).toEqual({ available: true, items: [{ cveId: "CVE-2026-0001", images: [{ id: fresh, name: "shop/api:2" }], fixable: true }] });
    expect(changes.deploys.map((d: Record<string, unknown>) => [d.action, d.stack, d.outcome, (d.actor as { name?: string } | null)?.name])).toEqual([
      ["deploy", "shop", "success", "admin"],
      ["deploy", "shop", "failure", "admin"],
      ["create", "blog", "success", "admin"],
    ]);
    expect(changes.containers).toMatchObject({
      removed: [{ name: "gone", actor: { name: "admin" } }],
      appeared: ["fresh"],
      disappeared: ["gone"],
      counts: { before: { running: 2, total: 2 }, beforeDay: addDays(today(), -1), now: { running: 2, total: 2 } },
    });

    // Who did it: only for audit readers.
    const viewer = (await json(await get("viewer", `/environments/${a.id}/dashboard/changes`))).changes;
    expect(viewer.deploys.every((d: { actor: unknown }) => d.actor === null)).toBe(true);
    expect(viewer.containers.removed[0].actor).toBeNull();
    expect((await get("opB", `/environments/${a.id}/dashboard/changes`)).status).toBe(403);
  });

  const cveIds = async (get: (who: string, path: string) => Promise<Response>, envId: string) =>
    ((await json(await get("admin", `/environments/${envId}/dashboard/changes`))).changes.cves.items as { cveId: string }[]).map((c) => c.cveId);

  it("an old critical CVE doesn't look new after its scan history is pruned", async () => {
    const { h, engine, a, get, idle } = await setup();
    const image = engine.resources.addImage({ tags: ["alpine:3.10.0"], size: 5_000_000 });
    h.trivy.reports.set(image, parsedFixture("trivy-alpine-3.10.0"));
    engine.add({ name: "app", ...HARDENED, imageId: image });
    h.scanner.request(a.id, image, "manual", { force: true });
    await idle();
    const critical = await cveIds(get, a.id);
    expect(critical.length).toBeGreaterThan(0); // new on the day it was first scanned

    // Two days later, enough rescans that the first scan's detail rows are pruned.
    h.clock.now += 2 * DAY;
    for (let i = 0; i <= DETAIL_SCANS_KEPT; i++) {
      h.scanner.request(a.id, image, "manual", { force: true });
      await idle();
      h.clock.now += 60_000;
    }
    const withDetail = h.db
      .selectDistinct({ scanId: schema.vulnerabilities.scanId })
      .from(schema.vulnerabilities)
      .innerJoin(schema.scans, eq(schema.scans.id, schema.vulnerabilities.scanId))
      .where(eq(schema.scans.imageId, image))
      .all();
    expect(withDetail).toHaveLength(DETAIL_SCANS_KEPT);
    expect(await cveIds(get, a.id)).toEqual([]);
  });

  it("first seen per environment: an image scanned elsewhere is new where it starts running", async () => {
    const { h, engine, engineB, a, b, get, idle } = await setup();
    const image = engine.resources.addImage({ tags: ["alpine:3.10.0"], size: 5_000_000 });
    engineB.resources.addImage({ id: image, tags: ["alpine:3.10.0"], size: 5_000_000 });
    h.trivy.reports.set(image, parsedFixture("trivy-alpine-3.10.0"));
    engine.add({ name: "app", ...HARDENED, imageId: image });
    h.scanner.request(a.id, image, "manual", { force: true });
    await idle();
    const critical = await cveIds(get, a.id);
    expect(critical.length).toBeGreaterThan(0);

    h.clock.now += 2 * DAY;
    expect(await cveIds(get, a.id)).toEqual([]);
    // bravo starts running the same image today; the scan is reused, not repeated.
    engineB.add({ name: "app", ...HARDENED, imageId: image });
    await h.evaluator.evaluate(b.id);
    expect(await cveIds(get, b.id)).toEqual(critical);
    h.clock.now += 2 * DAY;
    expect(await cveIds(get, b.id)).toEqual([]);
    expect(h.db.select().from(schema.scans).where(eq(schema.scans.imageId, image)).all()).toHaveLength(1);
  });
});

describe("first-run checklist", () => {
  it("derived steps, a per-user posture visit and dismissal, scoped to readable environments", async () => {
    const { h, engine, a, get, post, idle } = await setup();
    const img = engine.resources.addImage({ tags: ["alpine:3.10.0"], size: 5_000_000 });
    h.trivy.reports.set(img, parsedFixture("trivy-alpine-3.10.0"));
    engine.add({ name: "web", ...HARDENED, privileged: true, imageId: img });
    await h.evaluator.evaluate(a.id);
    const checklist = async (who: string) => (await json(await get(who, "/me/onboarding"))).onboarding;
    const done = (o: { steps: { id: string; done: boolean }[] }) => Object.fromEntries(o.steps.map((s) => [s.id, s.done]));

    let admin = await checklist("admin");
    expect(admin.steps.map((s: { id: string }) => s.id)).toEqual(["environment", "scan", "posture", "risk", "invite", "two_factor"]);
    // Other accounts exist already, so "Invite a teammate" is done; only user admins see it.
    expect(done(admin)).toEqual({ environment: true, scan: false, posture: false, risk: false, invite: true, two_factor: false });
    expect((await checklist("op")).steps.map((s: { id: string }) => s.id)).not.toContain("invite");
    // Only what each can do: neither an operator nor a viewer can accept a risk or edit a stack to fix one.
    for (const who of ["op", "viewer"]) expect((await checklist(who)).steps.map((s: { id: string }) => s.id)).toEqual(["environment", "scan", "posture", "two_factor"]);
    expect(admin).toMatchObject({ visible: true, complete: false, dismissed: false });
    expect(admin.steps.find((s: { id: string }) => s.id === "scan").href).toBe(`/env/${a.id}/vulnerabilities`);

    h.scanner.request(a.id, img, "manual", { force: true });
    await idle();
    expect(done(await checklist("admin")).scan).toBe(true);
    // Scoped: the scan in alpha doesn't count for someone who only reads bravo.
    expect(done(await checklist("opB")).scan).toBe(false);

    // Opening the Posture page: recorded once, per user.
    expect((await post("admin", "/me/onboarding/posture-viewed")).status).toBe(200);
    const first = h.db.select().from(schema.userOnboarding).all()[0]?.postureViewedAt;
    h.clock.now += 60_000;
    await post("admin", "/me/onboarding/posture-viewed");
    expect(h.db.select().from(schema.userOnboarding).all()[0]?.postureViewedAt).toEqual(first);
    expect(done(await checklist("admin")).posture).toBe(true);
    expect(done(await checklist("viewer")).posture).toBe(false);

    // Two-factor is a recommendation: anyone can dismiss that step on its own, and it stays gone.
    const step = (o: { steps: { id: string }[] }) => o.steps.find((s) => s.id === "two_factor");
    expect(step(await checklist("admin"))).toEqual({ id: "two_factor", done: false, href: "/settings/account?enrol=1", notice: "2fa_step" });
    expect((await post("admin", "/me/notices/2fa_step/dismiss")).status).toBe(200);
    expect(step(await checklist("admin"))).toBeUndefined();
    expect(step(await checklist("viewer"))).toBeDefined();

    // A risk accepted: the last step, so the checklist is complete and hides.
    const finding = (await json(await get("viewer", `/environments/${a.id}/posture/findings`))).findings.find((f: { ruleId: string }) => f.ruleId === "RP-C001");
    const accepted = await post("admin", `/environments/${a.id}/posture/findings/${finding.id}/accept`, { reason: "Needs raw devices until the migration", days: 30 });
    expect(accepted.status).toBe(200);
    admin = await checklist("admin");
    expect(admin).toMatchObject({ visible: false, complete: true, dismissed: false });

    // Dismissal is per user too.
    expect((await checklist("viewer")).visible).toBe(true);
    expect((await json(await post("viewer", "/me/onboarding/dismiss"))).onboarding).toMatchObject({ visible: false, dismissed: true });
    expect((await checklist("op")).visible).toBe(true);

    expect(h.auditRows().filter((r) => r.action.startsWith("onboarding.")).map((r) => [r.action, r.metadata?.outcome ?? r.outcome])).toHaveLength(3);
    expect((await h.request(h.app, "/api/me/onboarding")).status).toBe(401);
  });

  it("two-factor: a step to finish, not a recommendation to dismiss, where it's required", async () => {
    const { h, get, post } = await setup();
    h.settings.update({ "security.require_2fa": "admins" }, null);
    const step = async (who: string) => (await json(await get(who, "/me/onboarding"))).onboarding.steps.find((s: { id: string }) => s.id === "two_factor");
    expect(await step("admin")).toEqual({ id: "two_factor", done: false, href: "/settings/account?enrol=1" });
    expect(await step("op")).toMatchObject({ notice: "2fa_step" });
    // Skipped before (or upgraded from 0.7): the banner says it, the checklist doesn't come back for it.
    await post("op", "/me/notices/2fa_step/dismiss");
    h.settings.update({ "security.require_2fa": "everyone" }, null);
    expect(await step("op")).toBeUndefined();
  });
});
