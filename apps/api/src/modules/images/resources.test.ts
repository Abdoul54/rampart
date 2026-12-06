import { appendAuditRow } from "@rampart/db";
import type { Role } from "@rampart/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "../../test/docker-frames.ts";
import { createHarness, dockerHttpError, errno, failingDocker, FakeEngine, onlineDocker } from "../../test/harness.ts";
import { recordInterruptedPulls } from "./service.ts";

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
const opened = <T extends { status: number }>(r: T) => {
  if (r.status !== 101) throw new Error(`expected an open socket, got ${r.status}`);
  return r as unknown as { json: any[]; closed: Promise<{ code: number; reason: string }> };
};

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (stops.length) await stops.pop()?.();
});

async function setup() {
  const h = createHarness();
  const engine = new FakeEngine();
  h.docker.set(SOCK, onlineDocker({}, engine));
  h.docker.set(OTHER, onlineDocker({}, new FakeEngine()));
  const a = h.environments.create({ name: "alpha", endpoint: SOCK });
  const b = h.environments.create({ name: "bravo", endpoint: OTHER });
  const envs = { a: a.id, b: b.id };
  const cookie: Record<string, string> = {};
  for (const [name, grants] of Object.entries(ROLES)) {
    await h.createUser(`${name}@example.com`, grants.map((g: Grant) => ({ role: g.role, ...(g.env ? { environmentId: envs[g.env] } : {}) })));
    cookie[name] = (await h.login(`${name}@example.com`)).cookie;
  }
  const res = engine.resources;
  // Images: one used by a running container, one by a stopped one, one unused, one dangling, Rampart's own.
  const nginx = res.addImage({ tags: ["nginx:1.27"], digests: ["nginx@sha256:" + "1".repeat(64)], size: 50_000_000, env: ["API_TOKEN=img-s3cret", "PATH=/bin"], history: [{ Created: 1_764_000_000, CreatedBy: "RUN curl -u admin:hunter2 https://x", Size: 10, Comment: "" }] });
  const redis = res.addImage({ tags: ["redis:7", "cache:latest"], size: 30_000_000 });
  const unused = res.addImage({ tags: ["busybox:1"], size: 4_000_000 });
  const dangling = res.addImage({ tags: [], size: 2_000_000 });
  const self = res.addImage({ tags: ["rampart:dev"], size: 90_000_000 });
  res.addVolume({ name: "shop_db", labels: { "com.docker.compose.project": "shop" }, size: 1000 });
  res.addVolume({ name: "a".repeat(64), size: 200 }); // anonymous (old style)
  res.addVolume({ name: "anon2", labels: { "com.docker.volume.anonymous": "" }, size: 300 });
  res.addVolume({ name: "keepme", size: 400 });
  res.addVolume({ name: "rampart_data" });
  res.addVolume({ name: "nfs", driver: "local", options: { type: "cifs", device: "//srv/share", o: "addr=10.0.0.5,username=bob,password=hunter2" } });
  res.addNetwork({ name: "shop_default", labels: { "com.docker.compose.project": "shop" }, subnet: "172.20.0.0/16" });
  res.addNetwork({ name: "orphan_net" });
  res.addNetwork({ name: "rampart_net" });
  engine.add({ name: "web", imageId: nginx, mounts: ["shop_db"], networks: ["shop_default"] });
  engine.add({ name: "worker", imageId: redis, state: "exited" });
  engine.add({ name: "rampart", imageId: self, mounts: ["rampart_data"], networks: ["rampart_net"], labels: { "rampart.self": "true" } });
  const req = (who: string, path: string, init: { method?: string; json?: unknown } = {}, env = a.id) =>
    h.request(h.app, `/api/environments/${env}${path}`, { ...init, cookie: cookie[who] });
  return { h, engine, res, a, b, cookie, req, ids: { nginx, redis, unused, dangling, self } };
}

const pullDone = async (h: ReturnType<typeof createHarness>, jobId: string) => {
  await waitFor(() => h.images.jobs.get(jobId)?.job.status !== "running", 3000, "pull to finish");
  return h.images.jobs.get(jobId)?.job;
};

describe("resource permissions", () => {
  it("lets everyone read, operators pull, and only admins remove or prune", async () => {
    const { req, a, ids } = await setup();
    for (const path of ["/images", "/volumes", "/networks"]) expect((await req("viewer", path)).status).toBe(200);
    expect((await req("viewer", "/images/pull", { json: { ref: "alpine:3" } })).status).toBe(403);
    expect((await req("op", "/images/pull", { json: { ref: "alpine:3" } })).status).toBe(202);
    expect((await req("opB", "/images/pull", { json: { ref: "alpine:3" } })).status).toBe(403);
    expect((await req("opB", "/images", {}, a.id)).status).toBe(403);
    expect((await req("op", `/images/${ids.unused}`, { method: "DELETE", json: { confirmName: "busybox:1" } })).status).toBe(403);
    expect((await req("op", "/images/prune-preview")).status).toBe(403);
    expect((await req("op", "/volumes/prune", { json: { confirmName: "alpha" } })).status).toBe(403);
    expect((await req("op", "/networks/orphan_net", { method: "DELETE", json: { confirmName: "orphan_net" } })).status).toBe(403);
    expect((await req("admin", `/images/${ids.unused}`, { method: "DELETE", json: { confirmName: "busybox:1" } })).status).toBe(200);
  });

  it("validates ids and names before they reach a Docker path", async () => {
    const { req } = await setup();
    expect((await req("admin", "/images/nginx:latest")).status).toBe(400);
    expect((await req("admin", "/volumes/..%2Fcontainers")).status).toBe(400);
    expect((await req("admin", "/networks/a%2Fb")).status).toBe(400);
    expect((await req("op", "/images/pull", { json: { ref: "Nginx:1" } })).status).toBe(400);
    expect((await req("op", "/images/pull", { json: { ref: "a/../b" } })).status).toBe(400);
  });

  it("answers 503 when Docker is unreachable", async () => {
    const { h, req } = await setup();
    h.docker.set(SOCK, failingDocker(errno("ECONNREFUSED")));
    for (const path of ["/images", "/volumes", "/networks"]) expect((await req("viewer", path)).status).toBe(503);
  });
});

describe("images", () => {
  it("lists tags, digests, usage and Rampart's own image", async () => {
    const { req, ids } = await setup();
    const { images } = await json(await req("viewer", "/images"));
    const by = (id: string) => images.find((i: any) => i.id === id);
    expect(by(ids.nginx)).toMatchObject({ tags: ["nginx:1.27"], containers: 1, runningContainers: 1, dangling: false, isSelf: false, shortId: ids.nginx.slice(7, 19) });
    expect(by(ids.nginx).digests[0]).toMatch(/^nginx@sha256:/);
    expect(by(ids.redis)).toMatchObject({ containers: 1, runningContainers: 0 });
    expect(by(ids.dangling)).toMatchObject({ tags: [], dangling: true, containers: 0 });
    expect(by(ids.self).isSelf).toBe(true);
  });

  it("redacts secrets in the detail (env and build history)", async () => {
    const { req, ids } = await setup();
    const res = await req("viewer", `/images/${ids.nginx.slice(7, 19)}`);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain("img-s3cret");
    expect(text).not.toContain("hunter2");
    const { image } = JSON.parse(text);
    expect(image.env).toContainEqual({ name: "API_TOKEN", value: "••••••", redacted: true });
    expect(image.usedBy).toEqual([expect.objectContaining({ name: "web", state: "running" })]);
    expect(image.exposedPorts).toEqual(["80/tcp"]);
  });

  it("removes with a typed name, needs force for multi-tag or stopped users, never removes its own", async () => {
    const { h, req, ids, res } = await setup();
    const del = (id: string, body: unknown) => req("admin", `/images/${id}`, { method: "DELETE", json: body });
    expect((await del(ids.unused, { confirmName: "busybox" })).status).toBe(400);
    const own = await del(ids.self, { confirmName: "rampart:dev", force: true });
    expect(own.status).toBe(409);
    expect((await json(own)).error.message).toMatch(/Rampart itself/);
    const stopped = await del(ids.redis, { confirmName: "redis:7" });
    expect(stopped.status).toBe(409);
    expect((await json(stopped)).error.message).toMatch(/must be forced/);
    const forced = await del(ids.redis, { confirmName: "redis:7", force: true });
    expect(forced.status).toBe(200);
    expect(await json(forced)).toEqual({ untagged: ["redis:7", "cache:latest"], deleted: [ids.redis] });
    expect(res.images.has(ids.redis)).toBe(false);
    const row = h.auditRows().filter((r) => r.action === "images.remove").at(-1);
    expect(row).toMatchObject({ outcome: "success", targetType: "image", targetRef: ids.redis });
    expect(row?.metadata).toMatchObject({ name: "redis:7", tags: ["redis:7", "cache:latest"], force: true, deleted: [ids.redis] });
  });

  it("previews and prunes dangling or all unused images, confirmed with the environment name", async () => {
    const { h, req, ids, res } = await setup();
    const dangling = (await json(await req("admin", "/images/prune-preview"))).preview;
    expect(dangling.items.map((i: any) => i.id)).toEqual([ids.dangling]);
    expect(dangling.totalBytes).toBe(2_000_000);
    const unused = (await json(await req("admin", "/images/prune-preview?mode=unused"))).preview;
    expect(unused.items.map((i: any) => i.name).sort()).toEqual(["busybox:1", ids.dangling.slice(7, 19)].sort());

    expect((await req("admin", "/images/prune", { json: { mode: "unused", confirmName: "bravo" } })).status).toBe(400);
    const pruned = await req("admin", "/images/prune", { json: { mode: "dangling", confirmName: "alpha" } });
    expect(pruned.status).toBe(200);
    expect((await json(pruned)).result).toMatchObject({ deleted: [ids.dangling], spaceReclaimed: 2_000_000 });
    expect(res.images.has(ids.unused)).toBe(true);
    expect(res.calls.find((c) => c.op === "images.prune")?.opts).toEqual({ filters: { dangling: ["true"] } });
    const row = h.auditRows().filter((r) => r.action === "images.prune").at(-1);
    expect(row).toMatchObject({ outcome: "success", targetType: "environment" });
    expect(row?.metadata).toMatchObject({ mode: "dangling", deletedCount: 1, spaceReclaimed: 2_000_000 });
  });
});

describe("image pulls", () => {
  it("pulls in the background, folds progress, and audits start and finish", async () => {
    const { h, req, res, a } = await setup();
    // Hold the pull open until the duplicate check below has run (the default
    // fake pull finishes on the next tick, which raced the second request).
    const defaultPull = res.pullHandler;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    res.pullHandler = async (opts, out, signal) => {
      await gate;
      await defaultPull(opts, out, signal);
    };
    const started = await req("op", "/images/pull", { json: { ref: "alpine" } });
    expect(started.status).toBe(202);
    const { job } = await json(started);
    expect(job).toMatchObject({ kind: "pull", status: "running", ref: "alpine:latest", startedBy: "op" });
    // The same reference can't be pulled twice at once.
    expect((await req("admin", "/images/pull", { json: { ref: "alpine:latest" } })).status).toBe(409);
    release();

    const done = await pullDone(h, job.id);
    expect(done?.status).toBe("succeeded");
    expect(res.calls.find((c) => c.op === "image.pull")?.ref).toBe("alpine:latest");
    const lines = h.images.jobs.subscribeJob(job.id, () => {})?.backlog ?? [];
    expect(lines[0]).toBe("$ docker pull alpine:latest");
    expect(lines).toContain("No tag given: pulling :latest");
    expect(lines.some((l) => /: Pull complete$/.test(l))).toBe(true);
    expect(lines.some((l) => /^Digest: sha256:/.test(l))).toBe(true);

    const all = h.auditRows().filter((r) => r.action.startsWith("images.pull"));
    // The refused duplicate is audited too.
    expect(all.map((r) => `${r.action}:${r.outcome}`)).toEqual(["images.pull:success", "images.pull:error", "images.pull_finished:success"]);
    const rows = all.filter((r) => r.outcome === "success");
    expect(rows[0]?.metadata).toMatchObject({ ref: "alpine:latest", jobId: job.id });
    expect(rows[1]).toMatchObject({ envId: a.id, targetType: "image" });
    expect(rows[1]?.metadata).toMatchObject({ jobId: job.id, status: "succeeded", outcome: "success", digest: expect.stringMatching(/^sha256:/), imageId: expect.stringMatching(/^sha256:/) });

    const { pulls } = await json(await req("op", "/images/pulls"));
    expect(pulls).toEqual([expect.objectContaining({ id: job.id, ref: "alpine:latest", status: "succeeded" })]);
    expect((await json(await req("admin", "/images/pulls", {}, h.environments.list()[1]!.id))).pulls).toEqual([]);
  });

  it("pulls by digest and fails with a credentials hint when access is denied", async () => {
    const { h, req, res } = await setup();
    const digest = `sha256:${"b".repeat(64)}`;
    const byDigest = (await json(await req("op", "/images/pull", { json: { ref: `ghcr.io/org/app@${digest}` } }))).job;
    expect(byDigest.ref).toBe(`ghcr.io/org/app@${digest}`);
    await pullDone(h, byDigest.id);
    expect(res.calls.find((c) => c.op === "image.pull")?.ref).toBe(`ghcr.io/org/app:${digest}`);

    res.pullHandler = (_o, out) => {
      out.write(`${JSON.stringify({ status: "Pulling from org/private" })}\n`);
      out.write(`${JSON.stringify({ errorDetail: { message: "unauthorized: authentication required" }, error: "unauthorized: authentication required" })}\n`);
      out.end();
    };
    const denied = (await json(await req("op", "/images/pull", { json: { ref: "org/private:1" } }))).job;
    const failed = await pullDone(h, denied.id);
    expect(failed).toMatchObject({ status: "failed", error: expect.stringMatching(/authentication required.*credentials/) });
    const row = h.auditRows().filter((r) => r.action === "images.pull_finished").at(-1);
    expect(row?.metadata).toMatchObject({ status: "failed", outcome: "error" });

    res.failNext.set("image.pull", dockerHttpError(404, "pull access denied for nope, repository does not exist"));
    const missing = (await json(await req("op", "/images/pull", { json: { ref: "nope:1" } }))).job;
    expect(await pullDone(h, missing.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/pull access denied/) });
  });

  it("streams pull output to operators of that environment only", async () => {
    const { h, req, cookie, a, b, res } = await setup();
    let release = () => {};
    res.pullHandler = async (_o, out) => {
      out.write(`${JSON.stringify({ status: "Pulling fs layer", id: "abc" })}\n`);
      await new Promise<void>((r) => (release = r));
      out.write(`${JSON.stringify({ status: "Pull complete", id: "abc" })}\n`);
      out.end();
    };
    const { job } = await json(await req("op", "/images/pull", { json: { ref: "alpine:3" } }));
    const server = await h.listen();
    stops.push(server.close);
    const url = (env: string) => `${server.ws}/ws/environments/${env}/images/pulls/${job.id}/output`;
    expect((await h.openSocket(url(a.id), { cookie: cookie.viewer })).status).toBe(403);
    expect((await h.openSocket(url(b.id), { cookie: cookie.admin })).status).toBe(404);
    const s = opened(await h.openSocket(url(a.id), { cookie: cookie.op }));
    await waitFor(() => s.json.some((m) => m.type === "lines" && m.lines.includes("abc: Pulling fs layer")), 2000, "backlog");
    release();
    const closed = await s.closed;
    expect(closed.code).toBe(1000);
    expect(s.json[0]).toMatchObject({ type: "job", job: { id: job.id } });
    expect(s.json.at(-1)).toMatchObject({ type: "finished", job: { status: "succeeded" } });
    expect(s.json.flatMap((m) => (m.type === "lines" ? m.lines : []))).toContain("abc: Pull complete");
  });

  it("records pulls cut short by a restart as interrupted", async () => {
    const { h, a } = await setup();
    appendAuditRow(h.db, { action: "images.pull", userId: null, targetType: "image", targetRef: "x:1", envId: a.id, ip: null, metadata: { ref: "x:1", jobId: "j-1", outcome: "success" } }, new Date());
    expect(recordInterruptedPulls(h.db)).toBe(1);
    expect(recordInterruptedPulls(h.db)).toBe(0);
    const row = h.auditRows().at(-1);
    expect(row).toMatchObject({ action: "images.pull_finished" });
    expect(row?.metadata).toMatchObject({ jobId: "j-1", status: "interrupted" });
  });
});

describe("volumes", () => {
  it("lists usage, anonymity and compose project; hides the host path from non-admins", async () => {
    const { req } = await setup();
    const { volumes } = await json(await req("viewer", "/volumes"));
    const by = (n: string) => volumes.find((v: any) => v.name === n);
    expect(by("shop_db")).toMatchObject({ project: "shop", containers: 1, anonymous: false });
    expect(by("a".repeat(64)).anonymous).toBe(true);
    expect(by("anon2").anonymous).toBe(true);
    expect(by("rampart_data").isSelf).toBe(true);
    // Named first, anonymous last.
    expect(volumes.at(-1).anonymous).toBe(true);

    const asOp = (await json(await req("op", "/volumes/shop_db"))).volume;
    expect(asOp.mountpoint).toBeNull();
    expect(asOp.usedBy).toEqual([expect.objectContaining({ name: "web", destination: "/mnt/shop_db", readOnly: false })]);
    expect((await json(await req("admin", "/volumes/shop_db"))).volume.mountpoint).toBe("/var/lib/docker/volumes/shop_db/_data");
  });

  it("masks secrets in mount options", async () => {
    const { req } = await setup();
    const text = await (await req("admin", "/volumes/nfs")).text();
    expect(text).not.toContain("hunter2");
    const { volume } = JSON.parse(text);
    expect(volume.options).toContainEqual({ key: "o", value: "addr=10.0.0.5,username=bob,password=••••••", redacted: true });
  });

  it("caches sizes per environment for a minute", async () => {
    const { h, req, res } = await setup();
    const first = (await json(await req("viewer", "/volumes/sizes"))).sizes;
    expect(first.sizes).toMatchObject({ shop_db: 1000, keepme: 400, rampart_data: null });
    await req("viewer", "/volumes/sizes");
    expect(res.dfCalls).toBe(1);
    h.clock.now += 61_000;
    await req("viewer", "/volumes/sizes");
    expect(res.dfCalls).toBe(2);
  });

  it("removes unused volumes only, with a typed name", async () => {
    const { h, req, res } = await setup();
    const del = (name: string, confirmName = name) => req("admin", `/volumes/${name}`, { method: "DELETE", json: { confirmName } });
    expect((await del("keepme", "keep")).status).toBe(400);
    const used = await del("shop_db");
    expect(used.status).toBe(409);
    expect((await json(used)).error.message).toMatch(/In use by 1 container/);
    expect((await del("rampart_data")).status).toBe(409);
    expect((await del("keepme")).status).toBe(200);
    expect(res.volumes.has("keepme")).toBe(false);
    expect(h.auditRows().filter((r) => r.action === "volumes.remove").map((r) => r.outcome)).toEqual(["error", "error", "error", "success"]);
  });

  it("prunes anonymous unused volumes by default, named ones only when asked, skipping failures", async () => {
    const { h, req, res } = await setup();
    const anon = (await json(await req("admin", "/volumes/prune-preview"))).preview;
    expect(anon.items.map((i: any) => i.name).sort()).toEqual(["a".repeat(64), "anon2"].sort());
    expect(anon.totalBytes).toBe(500);
    const all = (await json(await req("admin", "/volumes/prune-preview?includeNamed=true"))).preview;
    expect(all.items.map((i: any) => i.name).sort()).toEqual(["a".repeat(64), "anon2", "keepme", "nfs"].sort());
    expect(all.totalBytes).toBeNull(); // nfs has no size

    res.failNext.set("volume.remove", dockerHttpError(409, "volume is in use"));
    const pruned = (await json(await req("admin", "/volumes/prune", { json: { confirmName: "alpha" } }))).result;
    expect(pruned.deleted.length + pruned.skipped.length).toBe(2);
    expect(pruned.skipped[0].reason).toMatch(/in use/);
    expect(res.volumes.has("keepme")).toBe(true);
    expect(res.volumes.has("shop_db")).toBe(true);
    const row = h.auditRows().filter((r) => r.action === "volumes.prune").at(-1);
    expect(row?.metadata).toMatchObject({ includeNamed: false, deletedCount: 1, skipped: [expect.any(String)] });
  });
});

describe("networks", () => {
  it("lists built-in networks first, with usage, and shows attached containers", async () => {
    const { req } = await setup();
    const { networks } = await json(await req("viewer", "/networks"));
    expect(networks.slice(0, 3).map((n: any) => n.name)).toEqual(["bridge", "host", "none"]);
    expect(networks.slice(0, 3).every((n: any) => n.builtIn)).toBe(true);
    const shop = networks.find((n: any) => n.name === "shop_default");
    expect(shop).toMatchObject({ project: "shop", containers: 1, subnets: ["172.20.0.0/16"], builtIn: false });
    const detail = (await json(await req("viewer", `/networks/${shop.id}`))).network;
    expect(detail.usedBy).toEqual([expect.objectContaining({ name: "web", ipv4: "172.18.0.2/16" })]);
    expect((await json(await req("viewer", "/networks/rampart_net"))).network.isSelf).toBe(true);
  });

  it("refuses built-in, in-use and Rampart's networks; removes unused ones", async () => {
    const { req, res } = await setup();
    const del = (name: string) => req("admin", `/networks/${name}`, { method: "DELETE", json: { confirmName: name } });
    expect((await del("bridge")).status).toBe(400);
    expect((await del("shop_default")).status).toBe(409);
    expect((await del("rampart_net")).status).toBe(409);
    expect((await del("orphan_net")).status).toBe(200);
    expect([...res.networks.values()].some((n) => n.name === "orphan_net")).toBe(false);
  });

  it("prunes exactly the unused networks it previews", async () => {
    const { req, res } = await setup();
    const preview = (await json(await req("admin", "/networks/prune-preview"))).preview;
    expect(preview.items.map((i: any) => i.name)).toEqual(["orphan_net"]);
    const result = (await json(await req("admin", "/networks/prune", { json: { confirmName: "alpha" } }))).result;
    expect(result).toEqual({ deleted: ["orphan_net"], spaceReclaimed: null, skipped: [] });
    expect(res.calls.some((c) => c.op === "networks.prune")).toBe(false);
    expect([...res.networks.values()].map((n) => n.name).sort()).toEqual(["bridge", "host", "none", "rampart_net", "shop_default"]);
  });
});
