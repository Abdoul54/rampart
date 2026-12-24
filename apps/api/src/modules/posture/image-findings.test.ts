import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, type Db, eq, IN_MEMORY, migrationsFolder, runMigrations, schema } from "@rampart/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "../../test/docker-frames.ts";
import { createHarness, FakeEngine, onlineDocker } from "../../test/harness.ts";
import { parsedFixture } from "../../test/trivy-fixtures.ts";
import type { NotificationFact } from "../notifications/facts.ts";

vi.setConfig({ testTimeout: 15_000 });

const SOCK = "unix:///var/run/a.sock";
const REASON = "Test key, revoked at the provider last week";
const json = async (res: Response) => (await res.json()) as Record<string, any>;

type Secret = { ruleId: string; path: string; title: string };
const PAT: Secret = { ruleId: "github-pat", path: "/app/config.env", title: "GitHub Personal Access Token" };
const AWS: Secret = { ruleId: "aws-access-key-id", path: "/app/config.env", title: "AWS Access Key ID" };
const ref = ({ ruleId, path }: Secret) => ({ ruleId, path });
const report = (secrets: Secret[]) => ({
  ...parsedFixture("trivy-leaky"),
  vulnerabilities: [],
  secrets: secrets.map((s) => ({ ...s, layerDiffId: null, category: "x", severity: "critical" as const })),
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

/** One host. `shop/web`, `shop/worker` and the container `cron` run the image `leaky`, which has one secret. */
async function setup(opts: { db?: Db; envId?: string } = {}) {
  const h = createHarness(opts.db ? { db: opts.db } : {});
  cleanups.push(() => h.scanner.stop());
  const engine = new FakeEngine();
  h.docker.set(SOCK, onlineDocker({}, engine));
  const envId = opts.envId ?? h.environments.create({ name: "alpha", endpoint: SOCK }).id;
  await h.monitor.checkAll();
  await h.createUser("admin@example.com", [{ role: "admin" }]);
  const { cookie } = await h.login("admin@example.com");
  const api = (path: string, body?: unknown) => h.request(h.app, `/api/environments/${envId}${path}`, { cookie, ...(body === undefined ? {} : { method: "POST", json: body }) });
  const image = (tag: string, secrets: Secret[]) => {
    const id = engine.resources.addImage({ tags: [tag], size: 1_000_000 });
    h.trivy.reports.set(id, report(secrets));
    return id;
  };
  const run = (name: string, imageId: string, tag: string) => {
    for (const [id, c] of engine.containers) if (c.spec.name === name) engine.containers.delete(id);
    const [project, service] = name.split("-");
    engine.add({ name, imageId, image: tag, ...(service ? { labels: { "com.docker.compose.project": project as string, "com.docker.compose.service": service } } : {}) });
  };
  const evaluate = () => h.evaluator.evaluate(envId);
  const scan = async (...ids: string[]) => {
    for (const id of ids) h.scanner.request(envId, id, "manual", { force: true });
    await waitFor(() => h.scanner.queue.size.running === 0 && h.scanner.queue.size.waiting === 0, 3000, "the scan queue to drain");
    await evaluate();
  };
  const findings = async (query = "") => (await json(await api(`/posture/findings${query}`))).findings as Record<string, any>[];
  const secretsOf = async (subject: string) => (await findings("?rule=RP-I004")).find((f) => f.subject === subject) as Record<string, any>;
  const summary = async () => (await json(await api("/posture"))).posture as Record<string, any>;
  const accept = async (subject: string) => {
    const r = await api(`/posture/findings/${(await secretsOf(subject)).id}/accept`, { reason: REASON, days: 30 });
    expect(r.status).toBe(200);
    return (await json(r)).finding as Record<string, any>;
  };
  const events = async (subject: string) => {
    const f = await secretsOf(subject);
    return h.db.select().from(schema.findingEvents).where(eq(schema.findingEvents.findingId, f.id)).all().map((e) => [e.fromStatus, e.toStatus, e.reason]);
  };
  const sent: NotificationFact[] = [];
  vi.spyOn(h.notifications, "emit").mockImplementation((fact: NotificationFact) => void sent.push(fact));
  /** The secret findings people were told about. */
  const newFindings = () => sent.flatMap((f) => (f.type === "finding.new" ? f.findings : [])).filter((f) => f.ruleId === "RP-I004");
  return { h, engine, envId, cookie, api, image, run, evaluate, scan, findings, secretsOf, summary, accept, events, sent, newFindings };
}

async function leaky(opts: Parameters<typeof setup>[0] = {}) {
  const t = await setup(opts);
  const id = t.image("acme/leaky:1", [PAT]);
  for (const name of ["shop-web", "shop-worker", "cron"]) t.run(name, id, "acme/leaky:1");
  return { ...t, id };
}

describe("accepting a secret covers only the secrets found at that time", () => {
  it("records them by rule id and path, and shows them", async () => {
    const t = await leaky();
    await t.scan(t.id);
    expect(await t.secretsOf("shop/web")).toMatchObject({ status: "open", acceptedSecrets: null });
    expect(await t.accept("shop/web")).toMatchObject({ status: "accepted", acceptedSecrets: [ref(PAT)] });
    await t.evaluate();
    expect(await t.secretsOf("shop/web")).toMatchObject({ status: "accepted", acceptedSecrets: [ref(PAT)] });
  });

  it.each([
    ["the same rule in another file", { ...PAT, path: "/srv/config.env" }],
    ["another rule in the same file", AWS],
  ])("a later image with %s opens it again, says why and notifies", async (_what, other) => {
    const t = await leaky();
    await t.scan(t.id);
    await t.accept("shop/web");
    const next = t.image("acme/leaky:2", [PAT, other]);
    t.run("shop-web", next, "acme/leaky:2");
    t.sent.length = 0;
    await t.scan(next);

    expect(await t.secretsOf("shop/web")).toMatchObject({ status: "open", acceptedBy: null, acceptedUntil: null, acceptedSecrets: null });
    expect((await t.events("shop/web")).at(-1)).toEqual(["accepted", "open", `A secret the acceptance doesn't cover: ${other.ruleId} in ${other.path}`]);
    expect(t.newFindings()).toEqual([expect.objectContaining({ ruleId: "RP-I004", subject: "shop/web" })]);
    // The acceptance is per service: the others still run the image they were accepted (or not) on.
    expect(await t.secretsOf("shop/worker")).toMatchObject({ status: "open" });
    // Accepting again covers both.
    expect((await t.accept("shop/web")).acceptedSecrets).toEqual([ref(PAT), ref(other)]);
  });

  it("a later image that replaces the secret with another one opens it again too", async () => {
    const t = await leaky();
    await t.scan(t.id);
    await t.accept("shop/web");
    const next = t.image("acme/leaky:2", [AWS]);
    t.run("shop-web", next, "acme/leaky:2");
    await t.scan(next);
    expect(await t.secretsOf("shop/web")).toMatchObject({ status: "open" });
  });

  it("a later image with the same secrets, or fewer, stays accepted, without an event", async () => {
    const t = await setup();
    const one = t.image("acme/leaky:1", [PAT, AWS]);
    t.run("shop-web", one, "acme/leaky:1");
    await t.scan(one);
    await t.accept("shop/web");
    const before = await t.events("shop/web");
    for (const [tag, secrets] of [["acme/leaky:2", [AWS, PAT]], ["acme/leaky:3", [PAT]]] as const) {
      const next = t.image(tag, [...secrets]);
      t.run("shop-web", next, tag);
      await t.scan(next);
      expect(await t.secretsOf("shop/web"), tag).toMatchObject({ status: "accepted" });
    }
    expect(await t.events("shop/web")).toEqual(before);
  });

  it("accepting several at once records each one's own", async () => {
    const t = await leaky();
    await t.scan(t.id);
    const ids = (await t.findings("?rule=RP-I004")).map((f) => f.id);
    expect((await t.api("/posture/findings/bulk-accept", { ids, reason: REASON, days: 30 })).status).toBe(200);
    for (const f of await t.findings("?rule=RP-I004")) expect(f).toMatchObject({ status: "accepted", acceptedSecrets: [ref(PAT)] });
  });

  it("the deploy gate asks again for an image with another secret, before it runs", async () => {
    const t = await setup();
    const yaml = (tag: string) => `services:\n  web:\n    image: ${tag}\n`;
    const one = t.image("acme/leaky:1", [PAT]);
    const two = t.image("acme/leaky:2", [PAT, AWS]);
    t.run("shop-web", one, "acme/leaky:1");
    await t.scan(one, two);
    await t.accept("shop/web");
    const gate = async (tag: string) => {
      const r = await t.api("/stacks/check", { composeYaml: yaml(tag), name: "shop" });
      expect(r.status).toBe(200);
      return ((await json(r)).result.findings as Record<string, any>[]).find((f) => f.ruleId === "RP-I004");
    };
    expect(await gate("acme/leaky:1")).toMatchObject({ accepted: true });
    expect(await gate("acme/leaky:2")).toMatchObject({ accepted: false });
  });
});

describe("accepting a planned deploy's secret, from the gate", () => {
  const yaml = (tag: string) => `services:\n  web:\n    image: ${tag}\n`;
  async function planned() {
    const t = await setup();
    const one = t.image("acme/leaky:1", [PAT]);
    const two = t.image("acme/leaky:2", [AWS]);
    const { stack } = await json(await t.api("/stacks", { name: "shop", composeYaml: yaml("acme/leaky:2") }));
    t.run("shop-web", one, "acme/leaky:1");
    await t.scan(one, two);
    const acceptPlan = async () => expect((await t.api(`/stacks/${stack.id}/gate/accept`, { ruleId: "RP-I004", service: "web", reason: REASON, days: 30 })).status).toBe(200);
    return { ...t, two, acceptPlan };
  }

  it("covers the image to deploy; the secret in the one still running opens again, and isn't news", async () => {
    const t = await planned();
    await t.acceptPlan();
    expect(await t.secretsOf("shop/web")).toMatchObject({ status: "accepted", acceptedSecrets: [ref(AWS)] });
    t.sent.length = 0;
    await t.evaluate();
    expect(await t.secretsOf("shop/web")).toMatchObject({ status: "open" });
    expect(t.newFindings()).toEqual([]);
  });

  it("deployed, it stays accepted", async () => {
    const t = await planned();
    await t.acceptPlan();
    t.run("shop-web", t.two, "acme/leaky:2");
    await t.evaluate();
    expect(await t.secretsOf("shop/web")).toMatchObject({ status: "accepted", acceptedSecrets: [ref(AWS)] });
  });

  it("keeps covering what was accepted before and still runs", async () => {
    const t = await planned();
    await t.accept("shop/web");
    await t.acceptPlan();
    await t.evaluate();
    expect(await t.secretsOf("shop/web")).toMatchObject({ status: "accepted", acceptedSecrets: [ref(PAT), ref(AWS)] });
  });
});

describe("one problem in an image is counted once", () => {
  it("the summary counts it once; the score still takes it off every service", async () => {
    const t = await leaky();
    await t.evaluate();
    const before = await t.summary();
    await t.scan(t.id);
    const after = await t.summary();
    expect(after.counts.critical).toBe(before.counts.critical + 1);
    expect(after.statusCounts.open).toBe(before.statusCounts.open + 1);
    // Per service, as in 0.8.0: 25 points each, and three criticals behind The Line's split.
    const score = (s: Record<string, any>, subject: string) => s.subjects.find((x: Record<string, any>) => x.subject === subject).score;
    for (const subject of ["shop/web", "shop/worker", "cron"]) expect(score(after, subject), subject).toBe(Math.max(0, score(before, subject) - 25));
    expect(after.scoreCounts.critical).toBe(before.scoreCounts.critical + 3);
    // The overview's worst findings: one entry, with how many it stands for.
    expect(after.top.filter((f: Record<string, any>) => f.ruleId === "RP-I004")).toEqual([expect.objectContaining({ imageId: t.id, imageRef: "acme/leaky:1", users: "2 services, 1 container" })]);
  });

  it("the list has every service's finding with its image; one finding brings the others on that image", async () => {
    const t = await leaky();
    await t.scan(t.id);
    await t.accept("shop/worker");
    const list = await t.findings("?rule=RP-I004");
    expect(list).toHaveLength(3);
    for (const f of list) expect(f).toMatchObject({ imageId: t.id, imageRef: "acme/leaky:1" });
    const one = (await json(await t.api(`/posture/findings/${list[0]?.id}`))).finding;
    expect(one.group.map((f: Record<string, any>) => [f.subject, f.status])).toEqual([["cron", "open"], ["shop/web", "open"], ["shop/worker", "accepted"]]);
    // A container rule is about one service: no image, no group.
    const other = (await t.findings()).find((f) => f.ruleId.startsWith("RP-C")) as Record<string, any>;
    expect(other).toMatchObject({ imageId: null, imageRef: null });
    expect((await json(await t.api(`/posture/findings/${other.id}`))).finding.group).toEqual([]);
  });

  it("a stack's own count too, while its score doesn't change", async () => {
    const t = await leaky();
    await t.evaluate();
    const stack = async () => (await json(await t.api("/posture/findings?stack=shop"))).score as Record<string, any>;
    const before = await stack();
    await t.scan(t.id);
    const after = await stack();
    expect(after.counts.critical).toBe(before.counts.critical + 1);
    expect(after.score).toBe(Math.max(0, before.score - 50));
  });

  it("on the overview: what's new names the image once; the fleet has both counts", async () => {
    const t = await leaky();
    await t.evaluate();
    t.h.clock.now += 2 * 86_400_000;
    await t.scan(t.id);
    const { findings } = (await json(await t.api("/dashboard/changes"))).changes;
    expect(findings.opened.filter((f: Record<string, any>) => f.ruleId === "RP-I004").map((f: Record<string, any>) => f.subject)).toEqual(["acme/leaky:1 (2 services, 1 container)"]);
    expect(findings.openedCount).toBe(findings.opened.length);
    const summary = await t.summary();
    const fleet = (await json(await t.h.request(t.h.app, "/api/fleet", { cookie: t.cookie }))).environments as Record<string, any>[];
    expect(fleet[0]).toMatchObject({ openFindings: summary.counts, scoreCounts: summary.scoreCounts });
  });

  it("notifies once for the image, naming who uses it", async () => {
    const t = await leaky();
    await t.evaluate();
    t.sent.length = 0;
    await t.scan(t.id);
    const facts = t.sent.filter((f) => f.type === "finding.new");
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ severity: "critical", findings: [{ ruleId: "RP-I004", subject: "acme/leaky:1 (2 services, 1 container)" }] });
  });

  it("a service that starts using the image later is open, whatever was accepted before", async () => {
    const t = await leaky();
    await t.scan(t.id);
    for (const s of ["shop/web", "shop/worker", "cron"]) await t.accept(s);
    expect((await t.summary()).counts.critical).toBe(0);
    t.run("shop-api", t.id, "acme/leaky:1");
    await t.evaluate();
    expect(await t.secretsOf("shop/api")).toMatchObject({ status: "open" });
    expect(await t.secretsOf("shop/web")).toMatchObject({ status: "accepted" });
  });
});

/** The migrations as 0.8.0 shipped them (0000 to 0016). */
function migrationsOf080(): string {
  const dir = mkdtempSync(join(tmpdir(), "rampart-migrations-"));
  cpSync(migrationsFolder, dir, { recursive: true });
  const path = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(path, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.slice(0, 17);
  expect(journal.entries.at(-1)?.tag).toBe("0016_two_factor_optional");
  writeFileSync(path, JSON.stringify(journal));
  return dir;
}

describe("upgrading from 0.8.0", () => {
  const DETAIL = "1 secret: GitHub Personal Access Token in /app/config.env";

  /** A 0.8.0 database: the secret is open on shop/web, accepted on shop/worker, fixed on shop/old, open on cron. */
  function database080(detail = DETAIL): Db {
    const db = createDb(IN_MEMORY);
    const folder = migrationsOf080();
    runMigrations(db, folder);
    rmSync(folder, { recursive: true, force: true });
    const sqlite = db.$client;
    const at = Date.parse("2026-11-20T00:00:00Z");
    const until = Date.parse("2027-01-20T00:00:00Z");
    sqlite.prepare("insert into environments (id,name,endpoint,created_at,updated_at) values ('e1','alpha',?,0,0)").run(SOCK);
    sqlite.prepare("insert into users (id,name,email,created_at,updated_at) values ('u1','Ada','ada@example.com',0,0)").run();
    const finding = sqlite.prepare(
      `insert into findings (id,environment_id,rule_id,target_type,target_ref,project,severity,status,detail,first_seen_at,last_seen_at,status_changed_at,accepted_by,reason,accepted_until)
       values (?,'e1','RP-I004',?,?,?,'critical',?,?,?,?,?,?,?,?)`,
    );
    const event = sqlite.prepare("insert into finding_events (id,finding_id,at,from_status,to_status,actor_id,reason,accepted_until) values (?,?,?,?,?,?,?,?)");
    const add = (id: string, type: string, subject: string, project: string | null, status: "open" | "accepted" | "fixed") => {
      const accepted = status === "accepted";
      finding.run(id, type, subject, project, status, detail, at, at, at, accepted ? "u1" : null, accepted ? REASON : null, accepted ? until : null);
      event.run(`${id}-1`, id, at, null, "open", null, "Detected", null);
      if (status !== "open") event.run(`${id}-2`, id, at, "open", status, accepted ? "u1" : null, accepted ? REASON : "No longer violated", accepted ? until : null);
    };
    const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    add(uuid(1), "service", "shop/web", "shop", "open");
    add(uuid(2), "service", "shop/worker", "shop", "accepted");
    add(uuid(3), "service", "shop/old", "shop", "fixed");
    add(uuid(4), "container", "cron", null, "open");
    return db;
  }

  /** The host as it was: the scan that 0.8.0 made is in the database, the same containers run. */
  async function upgraded(detail?: string) {
    const db = database080(detail);
    const t = await setup({ db, envId: "e1" });
    const id = t.image("acme/leaky:1", [PAT]);
    const clean = t.image("acme/clean:1", []);
    const scan = db.$client.prepare(
      `insert into scans (id,environment_id,image_id,image_ref,repositories,repo_digests,scanner,status,"trigger",queued_at,finished_at,summary)
       values (?,'e1',?,?,'[]','[]','trivy','done','event',0,1,null)`,
    );
    scan.run("s1", id, "acme/leaky:1");
    scan.run("s2", clean, "acme/clean:1");
    db.$client.prepare("insert into image_secrets (id,scan_id,path,layer_diff_id,rule_id,category,title,severity) values ('x1','s1',?,null,?,'GitHub',?,'critical')").run(PAT.path, PAT.ruleId, PAT.title);
    for (const name of ["shop-web", "shop-worker", "cron"]) t.run(name, id, "acme/leaky:1");
    t.run("shop-old", clean, "acme/clean:1");
    return { ...t, db, id };
  }
  const secretRows = (db: Db) => db.select().from(schema.findings).where(eq(schema.findings.ruleId, "RP-I004")).all().sort((a, b) => a.id.localeCompare(b.id));

  it("groups what was there without a single event, audit row or notification; statuses, reasons and dates stay", async () => {
    // The other rules' findings are new in this database: only the secret's rows existed in 0.8.0.
    const t = await upgraded();
    const rowsBefore = secretRows(t.db);
    const eventsBefore = t.db.select().from(schema.findingEvents).all();
    t.sent.length = 0;
    await t.evaluate();
    await t.evaluate();

    const ids = new Set(rowsBefore.map((r) => r.id));
    const ofSecrets = (rows: { findingId: string }[]) => rows.filter((e) => ids.has(e.findingId));
    expect(ofSecrets(t.db.select().from(schema.findingEvents).all())).toEqual(ofSecrets(eventsBefore));
    const audited = t.h.auditRows().filter((r) => r.action === "posture.transitions").flatMap((r) => r.metadata?.transitions as { ruleId: string }[]);
    expect(audited.filter((x) => x.ruleId === "RP-I004")).toEqual([]);
    expect(t.newFindings()).toEqual([]);

    const kept = (r: (typeof rowsBefore)[number]) => [r.id, r.status, r.reason, r.acceptedBy, r.acceptedUntil, r.firstSeenAt, r.statusChangedAt];
    expect(secretRows(t.db).map(kept)).toEqual(rowsBefore.map(kept));
    // Grouped from the first evaluation on; the fixed one never ran this image again and stays as it is.
    expect(secretRows(t.db).map((r) => [r.targetRef, r.imageId])).toEqual([["shop/web", t.id], ["shop/worker", t.id], ["shop/old", null], ["cron", t.id]]);
    expect((await t.summary()).counts.critical).toBe(1);
    expect((await t.summary()).statusCounts).toMatchObject({ accepted: 1, fixed: 1 });
  });

  it("before the first evaluation (the host is offline) nothing is grouped, and nothing is lost", async () => {
    const t = await upgraded();
    expect((await t.summary()).counts.critical).toBe(2);
    expect((await t.findings("?rule=RP-I004")).map((f) => f.status).sort()).toEqual(["accepted", "fixed", "open", "open"]);
  });

  it("an acceptance from 0.8.0 covers the secrets it was last seen with; a new one opens it again", async () => {
    const t = await upgraded();
    await t.evaluate();
    expect(await t.secretsOf("shop/worker")).toMatchObject({ status: "accepted", acceptedSecrets: [ref(PAT)] });
    const next = t.image("acme/leaky:2", [PAT, AWS]);
    t.run("shop-worker", next, "acme/leaky:2");
    await t.scan(next);
    expect(await t.secretsOf("shop/worker")).toMatchObject({ status: "open" });
  });

  it("one whose image changed while Rampart was down opens again, without a notification", async () => {
    const t = await upgraded("1 secret: AWS Access Key ID in /app/config.env");
    t.sent.length = 0;
    await t.evaluate();
    expect(await t.secretsOf("shop/worker")).toMatchObject({ status: "open" });
    expect(t.newFindings()).toEqual([]);
  });
});
