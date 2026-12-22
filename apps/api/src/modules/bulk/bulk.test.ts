import { appendAuditRow, eq, schema } from "@rampart/db";
import type { BulkJob, Role } from "@rampart/shared";
import { describe, expect, it, vi } from "vitest";
import { waitFor } from "../../test/docker-frames.ts";
import { createHarness, dockerHttpError, FakeEngine, onlineDocker } from "../../test/harness.ts";
import { recordInterruptedBulk } from "./service.ts";

// Signs in several users per test (real scrypt): see images/resources.test.ts.
vi.setConfig({ testTimeout: 15_000 });

const SOCK = "unix:///var/run/a.sock";
const OTHER = "unix:///var/run/b.sock";
const json = async (res: Response) => (await res.json()) as Record<string, any>;

type Grant = { role: Role; env?: "a" | "b" };
const PEOPLE: Record<string, Grant[]> = {
  admin: [{ role: "admin" }],
  op: [{ role: "operator" }],
  viewer: [{ role: "viewer" }],
  opB: [{ role: "operator", env: "b" }],
};

/** A promise and the function that settles it. */
function gate() {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

async function setup(who: string[] = ["admin"], opts: Parameters<typeof createHarness>[0] = {}) {
  const h = createHarness(opts);
  const engine = new FakeEngine();
  const other = new FakeEngine();
  h.docker.set(SOCK, onlineDocker({}, engine));
  h.docker.set(OTHER, onlineDocker({}, other));
  const a = h.environments.create({ name: "alpha", endpoint: SOCK });
  const b = h.environments.create({ name: "bravo", endpoint: OTHER });
  const envs = { a: a.id, b: b.id };
  const cookie: Record<string, string> = {};
  const ids: Record<string, string> = {};
  for (const name of who) {
    const u = await h.createUser(`${name}@example.com`, (PEOPLE[name] ?? []).map((g) => ({ role: g.role, ...(g.env ? { environmentId: envs[g.env] } : {}) })));
    ids[name] = u.id;
    cookie[name] = (await h.login(`${name}@example.com`)).cookie;
  }
  const req = (user: string, path: string, body?: unknown, env = a.id) =>
    h.request(h.app, `/api/environments/${env}/bulk${path}`, { ...(body !== undefined ? { json: body } : {}), cookie: cookie[user] ?? "", ip: "198.51.100.7" });
  /** Start a bulk job and wait for it: the job with its per-item results. */
  const run = async (path: string, body: unknown, user = "admin"): Promise<BulkJob> => {
    const res = await req(user, path, body);
    expect(res.status).toBe(202);
    return finish((await json(res)).job.id);
  };
  const finish = async (jobId: string): Promise<BulkJob> => {
    await waitFor(() => h.bulk.job(a.id, jobId)?.status !== "running", 5000, "the bulk job to finish");
    return h.bulk.job(a.id, jobId) as BulkJob;
  };
  const item = (name: string) => ({ id: [...engine.containers.values()].find((c) => c.spec.name === name)?.spec.id ?? "", name });
  const rows = (prefix: string) => h.auditRows().filter((r) => r.action.startsWith(prefix));
  const outcomes = (job: BulkJob) => Object.fromEntries((job.results ?? []).map((r) => [r.name, r.reason ? `${r.status}: ${r.reason}` : r.status]));
  const ops = (op: string) => engine.calls.filter((c) => c.op === op);
  return { h, engine, other, a, b, ids, cookie, req, run, finish, item, rows, outcomes, ops };
}

describe("bulk container actions", () => {
  it("run in the background: 202 at once, then a result for every item", async () => {
    const { engine, req, finish, item, outcomes } = await setup(["op"]);
    for (const name of ["web", "api"]) engine.add({ name });
    const hold = gate();
    engine.opGate = () => hold.wait;
    const res = await req("op", "/containers/stop", { items: [item("web"), item("api")] });
    expect(res.status).toBe(202);
    const { job } = await json(res);
    expect(job).toMatchObject({ kind: "containers.stop", status: "running", total: 2, counts: { done: 0, skipped: 0, failed: 0 }, startedBy: "op" });
    expect((await json(await req("op", ""))).job).toMatchObject({ id: job.id, status: "running" });

    hold.open();
    const done = await finish(job.id);
    expect(done).toMatchObject({ status: "succeeded", total: 2, counts: { done: 2, skipped: 0, failed: 0 }, error: null });
    expect(outcomes(done)).toEqual({ web: "done", api: "done" });
    expect((await json(await req("op", `/${job.id}`))).job.results).toHaveLength(2);
    // The list-level read carries the counts only.
    expect((await json(await req("op", ""))).job).toMatchObject({ id: job.id, status: "succeeded", results: null });
  });

  it("write a row for the start, one per item (named like the single action), and a summary, in that order", async () => {
    const { h, engine, a, ids, run, item, rows } = await setup();
    for (const name of ["web", "api"]) engine.add({ name, image: `${name}:1` });
    const job = await run("/containers/stop", { items: [item("web"), item("api")] });
    const all = rows("containers.");
    expect(all.map((r) => [r.action, r.outcome])).toEqual([
      ["containers.bulk_stop", "success"],
      ["containers.stop", "success"],
      ["containers.stop", "success"],
      ["containers.bulk_stop_finished", "success"],
    ]);
    expect(all.every((r) => r.userId === ids.admin && r.envId === a.id && r.ip === "198.51.100.7")).toBe(true);
    expect(all[0]?.metadata).toMatchObject({ jobId: job.id, count: 2, status: 202 });
    const web = all.find((r) => r.metadata.name === "web");
    expect(web).toMatchObject({ targetType: "container", targetRef: item("web").id });
    expect(web?.metadata).toMatchObject({ bulk: job.id, image: "web:1", changed: true, status: 200, outcome: "success" });
    expect(all[3]).toMatchObject({ targetType: "environment", targetRef: a.id });
    expect(all[3]?.metadata).toMatchObject({ jobId: job.id, status: "succeeded", total: 2, done: 2, skipped: 0, failed: 0, outcome: "success" });
    expect(h.auditRows().filter((r) => r.metadata.bulk === job.id)).toHaveLength(2);
  });

  it("skip Rampart's own containers, with the reason, and never ask Docker", async () => {
    const { engine, run, item, rows, outcomes, ops } = await setup();
    engine.add({ name: "rampart", labels: { "rampart.self": "true", "rampart.component": "app" } });
    engine.add({ name: "socket-proxy", labels: { "rampart.self": "true", "rampart.component": "socket-proxy" } });
    engine.add({ name: "web" });
    for (const [path, extra] of [["/containers/restart", {}], ["/containers/stop", {}], ["/containers/remove", { confirm: "remove", force: true }]] as const) {
      const job = await run(path, { items: ["rampart", "socket-proxy", "web"].map(item), ...extra });
      expect(outcomes(job), path).toEqual({
        rampart: "skipped: Rampart's own container",
        "socket-proxy": "skipped: Rampart's own container",
        web: "done",
      });
      expect(job.status, path).toBe("succeeded");
      expect(job.counts, path).toEqual({ done: 1, skipped: 2, failed: 0 });
    }
    expect([...ops("stop"), ...ops("restart"), ...ops("remove")].every((c) => c.id.startsWith("web".replace(/[^a-f0-9]/g, "a")))).toBe(true);
    expect([...engine.containers.values()].map((c) => c.spec.name)).toEqual(["rampart", "socket-proxy"]);
    const skipped = rows("containers.stop").filter((r) => r.metadata.skipped);
    expect(skipped.map((r) => [r.metadata.name, r.outcome, r.metadata.reason])).toEqual([
      ["rampart", "error", "Rampart's own container"],
      ["socket-proxy", "error", "Rampart's own container"],
    ]);
  });

  it("report partial failures item by item and carry on", async () => {
    const { engine, run, item, outcomes, rows } = await setup();
    for (const name of ["web", "api", "db"]) engine.add({ name });
    engine.failNext.set("stop:api", dockerHttpError(500, "cannot stop container: permission denied"));
    const job = await run("/containers/stop", { items: ["web", "api", "db"].map(item) });
    expect(job).toMatchObject({ status: "failed", counts: { done: 2, skipped: 0, failed: 1 }, error: "1 of 3 failed" });
    expect(outcomes(job)).toEqual({ web: "done", db: "done", api: "failed: Docker refused the request: cannot stop container: permission denied" });
    const api = rows("containers.stop").find((r) => r.metadata.name === "api");
    expect(api).toMatchObject({ outcome: "error" });
    expect(api?.metadata).toMatchObject({ status: 502, reason: expect.stringContaining("permission denied") });
    expect(rows("containers.bulk_stop_finished")).toMatchObject([{ outcome: "error" }]);
  });

  it("skip what is already done, gone or renamed since it was selected", async () => {
    const { engine, run, item, outcomes, ops } = await setup();
    engine.add({ name: "up" });
    engine.add({ name: "down", state: "exited" });
    engine.add({ name: "gone", state: "exited" });
    engine.add({ name: "renamed", state: "exited" });
    const items = ["up", "down", "gone", "renamed"].map(item);
    engine.containers.delete(item("gone").id);
    const renamed = engine.containers.get(item("renamed").id);
    if (renamed) renamed.spec.name = "other";
    const job = await run("/containers/start", { items });
    expect(outcomes(job)).toEqual({
      up: "skipped: Already running",
      down: "done",
      gone: "skipped: No longer there",
      renamed: "skipped: Now called other",
    });
    expect(job.status).toBe("succeeded");
    expect(ops("start")).toHaveLength(1);
  });

  it("remove needs the word typed, and checks it before anything happens", async () => {
    const { engine, req, item, rows, run } = await setup();
    engine.add({ name: "old", state: "exited" });
    for (const body of [{}, { confirm: "" }, { confirm: "Remove" }, { confirm: "yes" }]) {
      expect((await req("admin", "/containers/remove", { items: [item("old")], ...body })).status, JSON.stringify(body)).toBe(400);
    }
    expect(engine.containers.size).toBe(1);
    expect(rows("containers.remove")).toEqual([]);
    expect(rows("containers.bulk_remove").every((r) => r.outcome === "error")).toBe(true);
    await run("/containers/remove", { items: [item("old")], confirm: "remove" });
    expect(engine.containers.size).toBe(0);
  });

  it("remove leaves running containers alone unless forced", async () => {
    const { engine, run, item, outcomes, ops } = await setup();
    engine.add({ name: "live" });
    engine.add({ name: "dead", state: "exited" });
    const items = ["live", "dead"].map(item);
    expect(outcomes(await run("/containers/remove", { items, confirm: "remove" }))).toEqual({ live: "skipped: Running", dead: "done" });
    expect(ops("remove")).toMatchObject([{ opts: { force: false, v: false } }]);
    expect(outcomes(await run("/containers/remove", { items: [items[0]], confirm: "remove", force: true }))).toEqual({ live: "done" });
  });

  it("restart only what runs: a job that finished isn't started again by it", async () => {
    const { engine, run, item, outcomes, ops } = await setup();
    engine.add({ name: "web" });
    engine.add({ name: "migrate", state: "exited" });
    expect(outcomes(await run("/containers/restart", { items: ["web", "migrate"].map(item) }))).toEqual({ web: "done", migrate: "skipped: Not running" });
    expect(ops("restart")).toHaveLength(1);
  });

  it("four at a time", async () => {
    const { engine, run, item } = await setup();
    const names = Array.from({ length: 12 }, (_, i) => `c${i}`);
    names.forEach((name, i) => engine.add({ id: `${i.toString(16).padStart(2, "0")}${"e".repeat(62)}`, name }));
    engine.opGate = () => new Promise((resolve) => setTimeout(resolve, 5));
    const job = await run("/containers/restart", { items: names.map(item) });
    expect(job.counts.done).toBe(12);
    expect(engine.opsMaxInFlight).toBe(4);
  });

  it("one bulk action per environment at a time", async () => {
    const { h, engine, other, b, req, finish, item } = await setup();
    engine.add({ name: "web" });
    const there = other.add({ name: "web" });
    const hold = gate();
    engine.opGate = () => hold.wait;
    const { job } = await json(await req("admin", "/containers/stop", { items: [item("web")] }));
    const second = await req("admin", "/containers/start", { items: [item("web")] });
    expect(second.status).toBe(409);
    expect((await json(second)).error.message).toBe("Another bulk action is still running here. Wait for it to finish.");
    // Another environment isn't held up.
    expect((await req("admin", "/containers/stop", { items: [{ id: there, name: "web" }] }, b.id)).status).toBe(202);
    hold.open();
    await finish(job.id);
    await h.bulk.jobs.settle(2000);
    expect((await req("admin", "/containers/start", { items: [item("web")] })).status).toBe(202);
  });

  it("take 1 to 500 items, each once, with valid ids", async () => {
    const { engine, req, run, item, ops } = await setup();
    engine.add({ name: "web" });
    const many = Array.from({ length: 501 }, (_, i) => ({ id: `c${i}`, name: `c${i}` }));
    expect((await req("admin", "/containers/stop", { items: many })).status).toBe(400);
    expect((await req("admin", "/containers/stop", { items: [] })).status).toBe(400);
    expect((await req("admin", "/containers/stop", { items: [{ id: "../info", name: "x" }] })).status).toBe(400);
    const job = await run("/containers/stop", { items: [item("web"), item("web")] });
    expect(job.total).toBe(1);
    expect(ops("stop")).toHaveLength(1);
  });

  it("on shutdown: what's under way finishes, the rest is marked, and the job says interrupted", async () => {
    const { h, engine, req, item, finish, outcomes, rows, ops } = await setup();
    const names = Array.from({ length: 6 }, (_, i) => `c${i}`);
    names.forEach((name, i) => engine.add({ id: `${i.toString(16).padStart(2, "0")}${"e".repeat(62)}`, name }));
    const hold = gate();
    engine.opGate = () => hold.wait;
    const { job } = await json(await req("admin", "/containers/stop", { items: names.map(item) }));
    await waitFor(() => ops("stop").length === 4, 2000, "four in flight");
    h.bulk.jobs.abortAll();
    hold.open();
    const done = await finish(job.id);
    expect(done).toMatchObject({ status: "interrupted", counts: { done: 4, skipped: 2, failed: 0 } });
    expect(outcomes(done).c5).toBe("skipped: Rampart was shutting down");
    expect(rows("containers.stop")).toHaveLength(6);
    expect(rows("containers.bulk_stop_finished")).toMatchObject([{ outcome: "error", metadata: { status: "interrupted" } }]);
  });
});

describe("bulk permissions", () => {
  it("are those of the single actions, per environment", async () => {
    const { engine, req, item } = await setup(["op", "viewer", "opB"]);
    engine.add({ name: "web" });
    const items = [item("web")];
    const x = [{ id: "x", name: "x" }];
    const image = [{ id: "a".repeat(64), name: "x" }];
    for (const action of ["start", "stop", "restart"]) {
      expect((await req("viewer", `/containers/${action}`, { items })).status, action).toBe(403);
      expect((await req("opB", `/containers/${action}`, { items })).status, action).toBe(403);
    }
    // Removing is for admins, as it is one by one.
    expect((await req("op", "/containers/remove", { items, confirm: "remove" })).status).toBe(403);
    expect((await req("op", "/images/remove", { items: image, confirm: "remove" })).status).toBe(403);
    expect((await req("op", "/volumes/remove", { items: x, confirm: "remove" })).status).toBe(403);
    expect((await req("op", "/networks/remove", { items: x, confirm: "remove" })).status).toBe(403);
    expect((await req("opB", "")).status).toBe(403);
    expect((await req("viewer", "")).status).toBe(200);
    expect(engine.calls).toEqual([]);
  });

  it("are checked again before each item: a role taken away mid-run stops the rest", async () => {
    const { h, engine, ids, req, item, finish, outcomes, rows, ops } = await setup(["op"]);
    const names = Array.from({ length: 6 }, (_, i) => `c${i}`);
    names.forEach((name, i) => engine.add({ id: `${i.toString(16).padStart(2, "0")}${"e".repeat(62)}`, name }));
    const hold = gate();
    engine.opGate = () => hold.wait;
    const { job } = await json(await req("op", "/containers/stop", { items: names.map(item) }));
    await waitFor(() => ops("stop").length === 4, 2000, "four in flight");
    h.db.delete(schema.userRoles).where(eq(schema.userRoles.userId, ids.op ?? "")).run();
    hold.open();
    const done = await finish(job.id);
    expect(done.counts).toEqual({ done: 4, skipped: 2, failed: 0 });
    expect(outcomes(done)).toMatchObject({ c4: "skipped: You no longer have permission", c5: "skipped: You no longer have permission" });
    expect(ops("stop")).toHaveLength(4);
    expect(rows("containers.stop").filter((r) => r.outcome === "denied").map((r) => r.metadata.name)).toEqual(["c4", "c5"]);
  });

  it("so does disabling the user", async () => {
    const { h, engine, ids, req, item, finish, ops } = await setup(["admin", "op"]);
    const names = Array.from({ length: 5 }, (_, i) => `c${i}`);
    names.forEach((name, i) => engine.add({ id: `${i.toString(16).padStart(2, "0")}${"e".repeat(62)}`, name }));
    const hold = gate();
    engine.opGate = () => hold.wait;
    const { job } = await json(await req("op", "/containers/stop", { items: names.map(item) }));
    await waitFor(() => ops("stop").length === 4, 2000, "four in flight");
    h.users.disable({ id: ids.admin ?? "" }, ids.op ?? "", "op@example.com");
    hold.open();
    expect((await finish(job.id)).counts).toEqual({ done: 4, skipped: 1, failed: 0 });
  });
});

describe("bulk actions on an agent environment", () => {
  async function onAgent(mode: "full" | "read-only", opts: Parameters<typeof createHarness>[0] = {}) {
    const s = await setup(["admin"], opts);
    const agent = s.engine.add({ name: "rampart-agent", labels: { "rampart.self": "true", "rampart.component": "agent" } });
    s.engine.add({ name: "web" });
    s.h.db.update(schema.environments).set({ type: "agent" }).where(eq(schema.environments.id, s.a.id)).run();
    s.h.db.insert(schema.agents).values({ environmentId: s.a.id, publicKey: "k", keyFingerprint: "SHA256:k", enrolledAt: new Date(), mode }).run();
    s.h.environments.agentContainer = () => agent;
    return s;
  }

  it("skip the environment's own agent, even with force", async () => {
    const { run, item, outcomes, engine } = await onAgent("full");
    const items = ["rampart-agent", "web"].map(item);
    expect(outcomes(await run("/containers/stop", { items }))).toEqual({ "rampart-agent": "skipped: This environment's own agent", web: "done" });
    expect(outcomes(await run("/containers/remove", { items, confirm: "remove", force: true }))).toEqual({ "rampart-agent": "skipped: This environment's own agent", web: "done" });
    expect([...engine.containers.values()].map((c) => c.spec.name)).toEqual(["rampart-agent"]);
  });

  it("are refused as a whole on a read-only agent", async () => {
    const { h, req, item, engine } = await onAgent("read-only");
    const res = await req("admin", "/containers/stop", { items: [item("web")] });
    expect(res.status).toBe(403);
    expect((await json(res)).error.code).toBe("agent_read_only");
    expect((await req("admin", "/volumes/remove", { items: [{ id: "v", name: "v" }], confirm: "remove" })).status).toBe(403);
    expect(engine.calls).toEqual([]);
    expect(h.auditRows().find((r) => r.action === "containers.bulk_stop")).toMatchObject({ outcome: "denied" });
  });

  it("go at a pace the agent's tunnel accepts", async () => {
    const { run, engine, item } = await onAgent("full", { bulkAgentPace: { inFlight: 4, perSecond: 20, burst: 1 } });
    for (const [i, name] of ["c0", "c1", "c2"].entries()) engine.add({ id: `${i}f${"e".repeat(62)}`, name });
    const at = performance.now();
    await run("/containers/stop", { items: ["c0", "c1", "c2", "web"].map(item) });
    // One at once, then one every 50 ms.
    expect(performance.now() - at).toBeGreaterThan(130);
  });
});

describe("bulk removal of images, volumes and networks", () => {
  it("images: leaves those in use, needs force for several tags, never touches Rampart's own", async () => {
    const { engine, run, outcomes, rows } = await setup();
    const res = engine.resources;
    const used = res.addImage({ tags: ["nginx:1.27"] });
    const stopped = res.addImage({ tags: ["redis:7"] });
    const multi = res.addImage({ tags: ["app:1", "app:latest"] });
    const plain = res.addImage({ tags: ["busybox:1"] });
    const dangling = res.addImage({ tags: [] });
    const own = res.addImage({ tags: ["rampart:dev"] });
    engine.add({ name: "web", imageId: used });
    engine.add({ name: "cache", imageId: stopped, state: "exited" });
    engine.add({ name: "rampart", imageId: own, labels: { "rampart.self": "true" } });
    const items = [[used, "nginx:1.27"], [stopped, "redis:7"], [multi, "app:1"], [plain, "busybox:1"], [dangling, dangling.slice(7, 19)], [own, "rampart:dev"]].map(([id, name]) => ({ id, name }));
    expect(outcomes(await run("/images/remove", { items, confirm: "remove" }))).toEqual({
      "nginx:1.27": "skipped: Used by a running container",
      "redis:7": "skipped: Used by a stopped container",
      "app:1": "skipped: Has 2 tags",
      "busybox:1": "done",
      [dangling.slice(7, 19)]: "done",
      "rampart:dev": "skipped: Rampart runs on it",
    });
    expect(outcomes(await run("/images/remove", { items: items.filter((i) => i.id !== plain && i.id !== dangling), confirm: "remove", force: true }))).toEqual({
      "nginx:1.27": "skipped: Used by a running container",
      "redis:7": "done",
      "app:1": "done",
      "rampart:dev": "skipped: Rampart runs on it",
    });
    expect([...res.images.keys()].sort()).toEqual([used, own].sort());
    expect(rows("images.remove").find((r) => r.metadata.name === "busybox:1")).toMatchObject({ targetType: "image", targetRef: plain, outcome: "success" });
  });

  it("volumes and networks: leaves those in use, built in, or Rampart's own", async () => {
    const { engine, run, outcomes, rows, req } = await setup();
    const res = engine.resources;
    for (const name of ["data", "old", "rampart_data"]) res.addVolume({ name });
    const nets = Object.fromEntries(["shop_default", "orphan", "rampart_net"].map((name) => [name, res.addNetwork({ name })]));
    engine.add({ name: "web", mounts: ["data"], networks: ["shop_default"] });
    engine.add({ name: "rampart", mounts: ["rampart_data"], networks: ["rampart_net"], labels: { "rampart.self": "true" } });
    expect((await req("admin", "/volumes/remove", { items: [{ id: "old", name: "old" }] })).status).toBe(400);
    const volumes = await run("/volumes/remove", { items: ["data", "old", "rampart_data"].map((n) => ({ id: n, name: n })), confirm: "remove" });
    expect(outcomes(volumes)).toEqual({ data: "skipped: Used by 1 container", old: "done", rampart_data: "skipped: Rampart uses it" });
    const bridge = res.networkId("bridge");
    const networks = await run("/networks/remove", {
      items: [...Object.entries(nets).map(([name, id]) => ({ id, name })), { id: bridge, name: "bridge" }],
      confirm: "remove",
    });
    expect(outcomes(networks)).toEqual({
      shop_default: "skipped: Used by 1 container",
      orphan: "done",
      rampart_net: "skipped: Rampart uses it",
      bridge: "skipped: Built into Docker",
    });
    expect([...res.volumes.keys()]).toEqual(["data", "rampart_data"]);
    expect(rows("volumes.").map((r) => r.action)).toEqual(["volumes.bulk_remove", "volumes.bulk_remove", "volumes.remove", "volumes.remove", "volumes.remove", "volumes.bulk_remove_finished"]);
    expect(rows("networks.remove").filter((r) => r.outcome === "success")).toMatchObject([{ targetType: "network", metadata: { name: "orphan" } }]);
  });
});

describe("after a crash", () => {
  it("closes the audit trail of a bulk action that never finished, with what it had done", async () => {
    const { h, a, ids } = await setup();
    const row = (action: string, metadata: Record<string, unknown>) =>
      appendAuditRow(h.db, { action, userId: ids.admin ?? null, targetType: null, targetRef: null, envId: a.id, ip: null, metadata });
    row("containers.bulk_stop", { jobId: "j1", count: 3, status: 202, outcome: "success" });
    row("containers.stop", { bulk: "j1", name: "web", status: 200, outcome: "success" });
    row("containers.stop", { bulk: "j1", name: "db", status: 409, outcome: "failure", skipped: true });
    row("volumes.bulk_remove", { jobId: "j2", count: 1, status: 202, outcome: "success" });
    row("volumes.bulk_remove_finished", { jobId: "j2", status: "succeeded", outcome: "success" });
    row("images.bulk_remove", { status: 403, outcome: "failure" });
    expect(recordInterruptedBulk(h.db)).toBe(1);
    expect(h.auditRows().at(-1)).toMatchObject({
      action: "containers.bulk_stop_finished",
      outcome: "error",
      userId: ids.admin,
      envId: a.id,
      metadata: { jobId: "j1", status: "interrupted", total: 3, done: 1, skipped: 1, failed: 0, error: "Rampart restarted while it ran" },
    });
    expect(recordInterruptedBulk(h.db)).toBe(0);
  });
});
