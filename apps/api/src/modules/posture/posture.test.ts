import type { Role } from "@rampart/shared";
import { eq, schema } from "@rampart/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "../../test/docker-frames.ts";
import { createHarness, failingDocker, type FakeContainerSpec, FakeEngine, onlineDocker } from "../../test/harness.ts";
import { Debouncer, EventWatcher } from "./events.ts";

const SOCK = "unix:///var/run/a.sock";
const OTHER = "unix:///var/run/b.sock";
const DAY = 86_400_000;
const json = async (res: Response) => (await res.json()) as Record<string, any>;

/** A container that passes every rule. */
const HARDENED: Omit<FakeContainerSpec, "name"> = {
  image: "nginx:1.27",
  user: "1000",
  healthcheck: ["CMD", "true"],
  hostConfig: { Memory: 268_435_456, NanoCpus: 500_000_000, ReadonlyRootfs: true, SecurityOpt: ["no-new-privileges:true"] },
};
const compose = (project: string, service: string) => ({ "com.docker.compose.project": project, "com.docker.compose.service": service });

type Grant = { role: Role; env?: "a" | "b" };
const USERS: Record<string, Grant[]> = { admin: [{ role: "admin" }], op: [{ role: "operator" }], viewer: [{ role: "viewer" }], bAdmin: [{ role: "admin", env: "b" }] };

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (stops.length) await stops.pop()?.();
});

async function setup(opts: { selfContainerId?: string; endpoint?: string } = {}) {
  const h = createHarness(opts.selfContainerId ? { selfContainerId: opts.selfContainerId } : {});
  const engine = new FakeEngine();
  const endpoint = opts.endpoint ?? SOCK;
  h.docker.set(endpoint, onlineDocker({}, engine));
  h.docker.set(OTHER, onlineDocker({}, new FakeEngine()));
  const a = h.environments.create({ name: "alpha", endpoint });
  const b = h.environments.create({ name: "bravo", endpoint: OTHER });
  const envs = { a: a.id, b: b.id };
  const cookie: Record<string, string> = {};
  for (const [name, grants] of Object.entries(USERS)) {
    await h.createUser(`${name}@example.com`, grants.map((g) => ({ role: g.role, ...(g.env ? { environmentId: envs[g.env] } : {}) })));
    cookie[name] = (await h.login(`${name}@example.com`)).cookie;
  }
  const base = `/api/environments/${a.id}/posture`;
  const req = (who: string, path: string, init: { method?: string; json?: unknown } = {}) =>
    h.request(h.app, `${base}${path}`, { ...init, cookie: cookie[who] });
  const evaluate = () => h.evaluator.evaluate(a.id);
  const findings = async (query = "") => (await json(await req("admin", `/findings${query}`))).findings as Record<string, any>[];
  const find = async (ruleId: string, subject: string) => (await findings()).find((f) => f.ruleId === ruleId && f.subject === subject);
  return { h, engine, a, b, req, evaluate, findings, find, cookie };
}

describe("evaluation", () => {
  it("opens findings per subject, with live containers, names-only evidence and one audit row", async () => {
    const { h, engine, evaluate, findings } = await setup();
    engine.add({ name: "ok", ...HARDENED });
    engine.add({
      name: "risky",
      ...HARDENED,
      privileged: true,
      env: ["DB_PASSWORD=hunter2-s3cret"],
      inspectMounts: [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", RW: true }],
    });
    await evaluate();
    const list = await findings();
    expect(list.map((f) => [f.ruleId, f.subject, f.severity, f.status])).toEqual([
      ["RP-C001", "risky", "critical", "open"],
      ["RP-C002", "risky", "critical", "open"],
      ["RP-C014", "risky", "medium", "open"],
    ]);
    expect(list[0]?.containers).toEqual([{ id: expect.any(String), name: "risky", state: "running" }]);
    expect(list[0]?.exception).toBeNull();
    expect(JSON.stringify(list)).not.toContain("hunter2");

    const rows = h.auditRows().filter((r) => r.action === "posture.transitions");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.userId).toBeNull();
    expect(rows[0]?.metadata).toMatchObject({ count: 3, truncated: false });
    expect((rows[0]?.metadata.transitions as unknown[])[0]).toEqual({ ruleId: "RP-C001", subject: "risky", from: null, to: "open" });

    // Nothing changed: no new rows, no new audit.
    await evaluate();
    expect(h.auditRows().filter((r) => r.action === "posture.transitions")).toHaveLength(1);
  });

  it("keeps findings (and acceptances) across a recreate: identity is the subject, never the container id", async () => {
    const { engine, evaluate, find, req } = await setup();
    const first = engine.add({ id: "a".repeat(64), name: "shop-web-1", ...HARDENED, privileged: true, labels: compose("shop", "web") });
    const solo = engine.add({ id: "c".repeat(64), name: "solo", ...HARDENED, privileged: true });
    await evaluate();
    const before = await find("RP-C001", "shop/web");
    const soloBefore = await find("RP-C001", "solo");
    expect(before?.targetType).toBe("service");
    expect((await req("admin", `/findings/${before?.id}/accept`, { method: "POST", json: { reason: "Needs device access for the GPU" } })).status).toBe(200);

    // compose up --force-recreate / docker rm + run: new ids, same subjects.
    engine.containers.delete(first);
    engine.containers.delete(solo);
    engine.add({ id: "b".repeat(64), name: "shop-web-1", ...HARDENED, privileged: true, labels: compose("shop", "web") });
    engine.add({ id: "d".repeat(64), name: "solo", ...HARDENED, privileged: true });
    await evaluate();
    const after = await find("RP-C001", "shop/web");
    expect(after?.id).toBe(before?.id);
    expect(after?.status).toBe("accepted");
    expect(after?.containers.map((c: { id: string }) => c.id)).toEqual(["b".repeat(64)]);
    expect((await find("RP-C001", "solo"))?.id).toBe(soloBefore?.id);
  });

  it("fixes findings automatically, keeps the history, and reopens on regression", async () => {
    const { h, engine, evaluate, find, req } = await setup();
    const id = engine.add({ name: "web", ...HARDENED, privileged: true });
    await evaluate();
    const opened = await find("RP-C001", "web");

    const spec = engine.containers.get(id)?.spec;
    if (spec) spec.privileged = false;
    h.clock.now += 60_000;
    await evaluate();
    expect((await find("RP-C001", "web"))?.status).toBe("fixed");

    if (spec) spec.privileged = true;
    h.clock.now += 60_000;
    await evaluate();
    const detail = (await json(await req("viewer", `/findings/${opened?.id}`))).finding;
    expect(detail.status).toBe("open");
    expect(detail.history.map((e: Record<string, unknown>) => [e.from, e.to, e.reason, e.actor])).toEqual([
      ["fixed", "open", "Violated again", null],
      ["open", "fixed", "No longer violated", null],
      [null, "open", "Detected", null],
    ]);
  });

  it("marks findings of a gone subject removed (not fixed), keeps acceptances, and leaves unknown subjects alone", async () => {
    const { h, engine, a, evaluate, find, req } = await setup();
    const gone = engine.add({ name: "gone", ...HARDENED, privileged: true });
    const kept = engine.add({ name: "kept", ...HARDENED, privileged: true });
    const flaky = engine.add({ name: "flaky", ...HARDENED, privileged: true });
    await evaluate();
    const keptFinding = await find("RP-C001", "kept");
    await req("admin", `/findings/${keptFinding?.id}/accept`, { method: "POST", json: { reason: "Reviewed: legacy appliance" } });

    engine.containers.delete(gone);
    engine.containers.delete(kept);
    // Inspect fails for a reason other than 404: that subject is left as it was.
    const client = h.clients.get(a);
    const original = client.getContainer.bind(client);
    client.getContainer = (ref: string) => {
      const c = original(ref);
      return ref === flaky ? { ...c, inspect: async () => Promise.reject(Object.assign(new Error("boom"), { statusCode: 500 })) } : c;
    };
    await evaluate();
    expect((await find("RP-C001", "gone"))?.status).toBe("removed");
    expect((await find("RP-C001", "kept"))?.status).toBe("accepted");
    expect((await find("RP-C001", "flaky"))?.status).toBe("open");

    const summary = (await json(await req("viewer", ""))).posture;
    expect(summary.statusCounts).toEqual({ open: 1, accepted: 1, fixed: 0, removed: 1 });
  });

  it("judges deployed Rampart stacks' env secrets from the stored compose file", async () => {
    const { h, engine, a, evaluate, find } = await setup();
    const yaml = "services:\n  web:\n    image: nginx:1.27\n    environment:\n      APP_SECRET: literal-value\n      API_TOKEN: ${API_TOKEN}\n";
    await h.stacks.create(a.id, { name: "shop", composeYaml: yaml, env: "API_TOKEN=from-env-file\n" }, { id: "u", name: null });
    engine.add({ name: "shop-web-1", ...HARDENED, env: ["APP_SECRET=literal-value", "API_TOKEN=from-env-file"], labels: compose("shop", "web") });
    // A compose project Rampart doesn't manage: no file to judge, and the container check skips compose containers.
    engine.add({ name: "other-web-1", ...HARDENED, env: ["APP_SECRET=x"], labels: compose("other", "web") });
    await evaluate();
    const f = await find("RP-C014", "shop/web");
    expect(f).toMatchObject({ severity: "high", detail: "written in the compose file: APP_SECRET; from .env or interpolation: API_TOKEN" });
    expect(JSON.stringify(f)).not.toMatch(/literal-value|from-env-file/);
    expect(await find("RP-C014", "other/web")).toBeUndefined();
  });

  describe("Rampart's socket proxy: the documented exception needs a verified proxy, never labels alone", () => {
    const SELF_ID = "5e1f".padEnd(64, "0");
    const PROXY_HOST = "tcp://socket-proxy:2375";
    const SOCKET_MOUNT = [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", RW: false }];
    const PROXY_LABELS = { ...compose("rampart", "socket-proxy"), "rampart.self": "true", "rampart.component": "socket-proxy" };
    const OFFICIAL = `lo119/rampart-socket-proxy@sha256:${"a".repeat(64)}`;

    /** The recommended compose install: Rampart on default + docker-api, the proxy on docker-api as "socket-proxy". */
    async function install(proxy: Partial<FakeContainerSpec> = {}, image: { digests?: string[] } = { digests: [OFFICIAL] }) {
      const ctx = await setup({ selfContainerId: SELF_ID, endpoint: PROXY_HOST });
      const proxyImage = ctx.engine.resources.addImage({ tags: ["lo119/rampart-socket-proxy:0.2"], ...image });
      ctx.engine.add({ id: SELF_ID, name: "rampart-rampart-1", ...HARDENED, labels: { ...compose("rampart", "rampart"), "rampart.self": "true", "rampart.component": "app" }, networks: ["rampart_default", "rampart_docker-api"], aliases: ["rampart"] });
      ctx.engine.add({
        name: "rampart-socket-proxy-1",
        ...HARDENED,
        image: "lo119/rampart-socket-proxy:0.2",
        imageId: proxyImage,
        labels: PROXY_LABELS,
        inspectMounts: SOCKET_MOUNT,
        networks: ["rampart_docker-api"],
        aliases: ["socket-proxy"],
        ...proxy,
      });
      await ctx.evaluate();
      return ctx;
    }

    it("the proxy Rampart connects through, from the official image, gets the exception", async () => {
      const { find } = await install();
      const f = await find("RP-C002", "rampart/socket-proxy");
      expect(f?.status).toBe("open");
      expect(f?.exception).toMatch(/socket proxy/);
    });

    it("the same labels and service name on a user's own image mounting docker.sock: no exception", async () => {
      const { find } = await install({}, { digests: [] });
      expect((await find("RP-C002", "rampart/socket-proxy"))?.exception).toBeNull();
    });

    it("an image from another repository, named like the proxy: no exception", async () => {
      const { find } = await install({}, { digests: [`evil/rampart-socket-proxy@sha256:${"b".repeat(64)}`] });
      expect((await find("RP-C002", "rampart/socket-proxy"))?.exception).toBeNull();
    });

    it("the official image run by someone else (not what Rampart connects through): no exception", async () => {
      const { find } = await install({ name: "mine-socket-proxy-1", labels: { ...PROXY_LABELS, ...compose("mine", "socket-proxy") }, networks: ["mine_default"], aliases: ["socket-proxy"] });
      expect((await find("RP-C002", "mine/socket-proxy"))?.exception).toBeNull();
    });

    it("the official image publishing its port on the host: no exception", async () => {
      const { find } = await install({ hostConfig: { ...HARDENED.hostConfig, PortBindings: { "2375/tcp": [{ HostIp: "0.0.0.0", HostPort: "2375" }] } } });
      expect((await find("RP-C002", "rampart/socket-proxy"))?.exception).toBeNull();
    });

    it("outside Docker (no container of Rampart's to anchor to): no exception", async () => {
      const { engine, evaluate, find } = await setup({ endpoint: PROXY_HOST });
      const img = engine.resources.addImage({ tags: ["lo119/rampart-socket-proxy:0.2"], digests: [OFFICIAL] });
      engine.add({ name: "rampart-socket-proxy-1", ...HARDENED, imageId: img, labels: PROXY_LABELS, inspectMounts: SOCKET_MOUNT, networks: ["rampart_docker-api"], aliases: ["socket-proxy"] });
      await evaluate();
      expect((await find("RP-C002", "rampart/socket-proxy"))?.exception).toBeNull();
    });
  });

  it("quick-try mode: the app with the raw socket gets exactly the documented findings, each with the compose link", async () => {
    const SELF_ID = "9017".padEnd(64, "0");
    const { engine, evaluate, findings } = await setup({ selfContainerId: SELF_ID });
    // `docker run -d -p 9443:9443 -v /var/run/docker.sock:… -v rampart_data:/data lo119/rampart:0.2`:
    // no user (it drops root itself), image healthcheck, no limits, writable root, no no-new-privileges.
    engine.add({
      id: SELF_ID,
      name: "rampart",
      image: "lo119/rampart:0.2",
      user: "",
      processUser: "1000",
      healthcheck: ["CMD", "wget"],
      labels: { "rampart.self": "true", "rampart.component": "app" },
      inspectMounts: [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", RW: true }],
    });
    await evaluate();
    const list = await findings();
    expect(list.map((f) => f.ruleId).sort()).toEqual(["RP-C002", "RP-C009", "RP-C010", "RP-C012", "RP-C018"]);
    for (const f of list) {
      expect(f.exception, f.ruleId).toBe("Quick-try mode: fine for testing. For real servers, use the compose install.");
      expect(f.exceptionLink, f.ruleId).toBe("https://github.com/Abdoul54/rampart#install-with-docker-compose-recommended");
    }
  });

  it("an app-labelled container that isn't this process gets no quick-try note", async () => {
    const { engine, evaluate, findings } = await setup({ selfContainerId: "9017".padEnd(64, "0") });
    engine.add({ name: "imposter", user: "", labels: { "rampart.self": "true", "rampart.component": "app" }, inspectMounts: [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", RW: true }] });
    await evaluate();
    for (const f of await findings()) expect(f.exception, f.ruleId).toBeNull();
  });

  it("RP-C008 judges the user the main process runs as, and falls back to the configuration when it can't be seen", async () => {
    const { engine, evaluate, find } = await setup();
    engine.add({ name: "drops-root", ...HARDENED, user: "", processUser: "postgres" });
    engine.add({ name: "stays-root", ...HARDENED, user: "", processUser: "root" });
    engine.add({ name: "unseen", ...HARDENED, user: "", processUser: null });
    engine.add({ name: "escalates", ...HARDENED, user: "1000", processUser: "root" });
    await evaluate();
    expect(await find("RP-C008", "drops-root")).toBeUndefined();
    expect((await find("RP-C008", "stays-root"))?.detail).toBe("No user set: the image runs as root");
    expect((await find("RP-C008", "unseen"))?.detail).toBe("No user set: the image runs as root");
    expect((await find("RP-C008", "escalates"))?.detail).toBe("user: 1000, but the main process runs as root");
  });

  it("records the error and changes nothing when Docker is unreachable", async () => {
    const { h, engine, a, evaluate, findings, req } = await setup();
    engine.add({ name: "web", ...HARDENED, privileged: true });
    await evaluate();
    h.docker.set(SOCK, failingDocker(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })));
    h.clients.forget(a.id);
    await evaluate();
    expect((await findings()).map((f) => f.status)).toEqual(["open"]);
    const summary = (await json(await req("admin", ""))).posture;
    expect(summary.error).toMatch(/ECONNREFUSED/);
    const res = await req("op", "/evaluate", { method: "POST" });
    expect(res.status).toBe(503);
  });
});

describe("acceptance", () => {
  it("needs admin, a reason and an expiry (default 90 days, max 365), and audits accept and revoke", async () => {
    const { h, engine, evaluate, find, req, b, cookie } = await setup();
    engine.add({ name: "web", ...HARDENED, privileged: true });
    await evaluate();
    const f = await find("RP-C001", "web");
    const accept = (who: string, body: unknown) => req(who, `/findings/${f?.id}/accept`, { method: "POST", json: body });

    expect((await accept("op", { reason: "Operators can't accept risk" })).status).toBe(403);
    expect((await accept("viewer", { reason: "Viewers can't accept risk" })).status).toBe(403);
    // Admin of another environment only.
    expect((await accept("bAdmin", { reason: "Scoped to bravo, not alpha" })).status).toBe(403);
    expect((await accept("admin", { reason: "short" })).status).toBe(400);
    expect((await accept("admin", { reason: "Long enough reason", days: 366 })).status).toBe(400);

    const ok = await json(await accept("admin", { reason: "GPU passthrough, reviewed" }));
    expect(ok.finding.status).toBe("accepted");
    expect(ok.finding.acceptedBy.name).toBeTruthy();
    expect(Date.parse(ok.finding.acceptedUntil) - h.clock.now).toBe(90 * DAY);

    // Extend.
    expect((await json(await accept("admin", { reason: "Extended after review", days: 365 }))).finding.acceptedUntil).toBe(new Date(h.clock.now + 365 * DAY).toISOString());

    const revoke = await json(await req("admin", `/findings/${f?.id}/revoke`, { method: "POST", json: { reason: "Hardware replaced" } }));
    expect(revoke.finding.status).toBe("open");
    expect((await req("admin", `/findings/${f?.id}/revoke`, { method: "POST", json: {} })).status).toBe(409);

    const audit = h.auditRows().filter((r) => r.action.startsWith("posture.accept") || r.action.startsWith("posture.revoke"));
    expect(audit.map((r) => `${r.action}:${r.outcome}`)).toEqual([
      "posture.accept:denied",
      "posture.accept:denied",
      "posture.accept:denied",
      "posture.accept:error",
      "posture.accept:error",
      "posture.accept:success",
      "posture.accept:success",
      "posture.revoke:success",
      "posture.revoke:error",
    ]);
    expect(audit[5]?.metadata).toMatchObject({ ruleId: "RP-C001", subject: "web", days: 90, reason: "GPU passthrough, reviewed", from: "open" });
    expect(audit[5]?.targetType).toBe("finding");

    // Findings of another environment are not reachable through this one.
    const other = await h.request(h.app, `/api/environments/${b.id}/posture/findings/${f?.id}`, { cookie: cookie.admin });
    expect(other.status).toBe(404);
  });

  it("refuses to accept fixed or removed findings", async () => {
    const { engine, evaluate, find, req } = await setup();
    const id = engine.add({ name: "web", ...HARDENED, privileged: true });
    await evaluate();
    const f = await find("RP-C001", "web");
    engine.containers.delete(id);
    await evaluate();
    const res = await req("admin", `/findings/${f?.id}/accept`, { method: "POST", json: { reason: "Too late, it's gone" } });
    expect(res.status).toBe(409);
  });

  it("reopens expired acceptances, by the sweep (even offline) and by evaluation", async () => {
    const { h, engine, evaluate, find, req } = await setup();
    engine.add({ name: "web", ...HARDENED, privileged: true, user: "" });
    await evaluate();
    const priv = await find("RP-C001", "web");
    const root = await find("RP-C008", "web");
    await req("admin", `/findings/${priv?.id}/accept`, { method: "POST", json: { reason: "Short exception", days: 1 } });
    await req("admin", `/findings/${root?.id}/accept`, { method: "POST", json: { reason: "Short exception", days: 2 } });

    h.clock.now += DAY + 1;
    expect(h.evaluator.sweepExpired().map((t) => [t.ruleId, t.from, t.to])).toEqual([["RP-C001", "accepted", "open"]]);
    expect((await find("RP-C001", "web"))?.status).toBe("open");

    h.clock.now += DAY;
    await evaluate();
    const detail = (await json(await req("admin", `/findings/${root?.id}`))).finding;
    expect(detail.status).toBe("open");
    expect(detail.history[0]).toMatchObject({ from: "accepted", to: "open", reason: "Acceptance expired", actor: null });
    expect(h.auditRows().filter((r) => r.action === "posture.transitions").at(-1)?.metadata.transitions).toEqual([
      { ruleId: "RP-C008", subject: "web", from: "accepted", to: "open" },
    ]);
  });

  it("an acceptance that expires while the subject is gone becomes removed", async () => {
    const { h, engine, evaluate, find, req } = await setup();
    const id = engine.add({ name: "web", ...HARDENED, privileged: true });
    await evaluate();
    const f = await find("RP-C001", "web");
    await req("admin", `/findings/${f?.id}/accept`, { method: "POST", json: { reason: "Short exception", days: 1 } });
    engine.containers.delete(id);
    await evaluate();
    expect((await find("RP-C001", "web"))?.status).toBe("accepted");
    h.clock.now += 2 * DAY;
    h.evaluator.sweepExpired();
    expect((await find("RP-C001", "web"))?.status).toBe("removed");
  });
});

describe("scores", () => {
  it("scores containers and stacks by their open findings, and the environment by the mean with a critical cap", async () => {
    const { engine, evaluate, req, find } = await setup();
    for (const n of ["a", "b", "c"]) engine.add({ name: n, ...HARDENED });
    const web = engine.add({ name: "shop-web-1", ...HARDENED, privileged: true, labels: compose("shop", "web") });
    engine.add({ name: "shop-db-1", ...HARDENED, hostConfig: { ...HARDENED.hostConfig, Memory: 0 }, labels: compose("shop", "db") });
    await evaluate();

    let summary = (await json(await req("viewer", ""))).posture;
    // Subjects: 100, 100, 100, 75 (critical), 96 (medium) -> mean 94, capped to D by the open critical.
    expect(summary).toMatchObject({ score: 94, uncappedGrade: "A", grade: "D", cappedByCritical: true, counts: { critical: 1, high: 0, medium: 1, low: 0 } });
    expect(summary.subjects[0]).toMatchObject({ subject: "shop/web", score: 75, grade: "C" });
    expect(summary.top.map((f: { ruleId: string }) => f.ruleId)).toEqual(["RP-C001", "RP-C009"]);

    const stack = await json(await req("viewer", "/findings?stack=shop"));
    expect(stack.score).toEqual({ score: 71, grade: "C", penalty: 29, counts: { critical: 1, high: 0, medium: 1, low: 0 } });
    const container = await json(await req("viewer", `/findings?container=${web.slice(0, 12)}`));
    expect(container.score).toMatchObject({ score: 75, grade: "C" });
    expect(container.findings.map((f: { subject: string }) => f.subject)).toEqual(["shop/web"]);
    expect((await req("viewer", "/findings?container=nope")).status).toBe(404);

    // Accepted findings don't count.
    await req("admin", `/findings/${(await find("RP-C001", "shop/web"))?.id}/accept`, { method: "POST", json: { reason: "Reviewed and accepted" } });
    summary = (await json(await req("viewer", ""))).posture;
    expect(summary).toMatchObject({ score: 99, grade: "A", cappedByCritical: false });
  });

  it("filters by severity, status and rule, and validates the query", async () => {
    const { engine, evaluate, req } = await setup();
    engine.add({ name: "web", ...HARDENED, privileged: true, user: "" });
    await evaluate();
    const ids = async (q: string) => (await json(await req("viewer", `/findings${q}`))).findings.map((f: { ruleId: string }) => f.ruleId);
    expect(await ids("?severity=critical")).toEqual(["RP-C001"]);
    expect(await ids("?severity=medium,critical&status=open")).toEqual(["RP-C001", "RP-C008"]);
    expect(await ids("?rule=RP-C008")).toEqual(["RP-C008"]);
    expect(await ids("?status=fixed")).toEqual([]);
    expect((await req("viewer", "/findings?severity=urgent")).status).toBe(400);
    expect((await req("viewer", "/findings?rule=DROP")).status).toBe(400);
  });
});

describe("routes", () => {
  it("lets every role read and re-evaluate, rate-limited per environment and audited", async () => {
    const { h, engine, a, req, cookie } = await setup();
    engine.add({ name: "web", ...HARDENED, privileged: true });
    for (const who of ["admin", "op", "viewer"]) {
      expect((await req(who, "")).status, who).toBe(200);
      expect((await req(who, "/findings")).status, who).toBe(200);
    }
    expect((await req("bAdmin", "")).status).toBe(403);
    const res = await json(await req("viewer", "/evaluate", { method: "POST" }));
    expect(res.posture.statusCounts.open).toBe(1);
    expect(h.auditRows().find((r) => r.action === "posture.evaluate")).toMatchObject({ outcome: "success", envId: a.id, metadata: { open: 1 } });

    const limited = createHarness({ evaluateLimit: { max: 1, windowMs: 10_000 } });
    limited.docker.set(SOCK, onlineDocker({}, new FakeEngine()));
    const env = limited.environments.create({ name: "alpha", endpoint: SOCK });
    await limited.createUser("v@example.com", [{ role: "viewer" }]);
    const vc = (await limited.login("v@example.com")).cookie;
    const hit = () => limited.request(limited.app, `/api/environments/${env.id}/posture/evaluate`, { method: "POST", cookie: vc });
    expect((await hit()).status).toBe(200);
    expect((await hit()).status).toBe(429);
    limited.clock.now += 10_001;
    expect((await hit()).status).toBe(200);
    void cookie;
  });

  it("deletes an environment's findings with it", async () => {
    const { h, engine, a, evaluate, findings } = await setup();
    engine.add({ name: "web", ...HARDENED, privileged: true });
    await evaluate();
    expect(await findings()).toHaveLength(1);
    h.environments.remove(a.id, "alpha");
    expect(h.db.$client.prepare("select count(*) as n from findings").get()).toEqual({ n: 0 });
    expect(h.db.$client.prepare("select count(*) as n from finding_events").get()).toEqual({ n: 0 });
  });
});

describe("events", () => {
  it("debounces: quiet period, but never later than the max wait", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = new Debouncer(fn, { quietMs: 2_000, maxWaitMs: 10_000 });
    d.trigger();
    vi.advanceTimersByTime(1_500);
    d.trigger();
    vi.advanceTimersByTime(1_999);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);

    // A constant stream of events (every second) still fires after 10 s.
    for (let i = 0; i < 9; i++) {
      d.trigger();
      vi.advanceTimersByTime(1_000);
    }
    expect(fn).toHaveBeenCalledTimes(1);
    d.trigger();
    vi.advanceTimersByTime(1_000);
    expect(fn).toHaveBeenCalledTimes(2);
    d.cancel();
  });

  it("evaluates on container events (debounced) and after a reconnect", async () => {
    const h = createHarness();
    const engine = new FakeEngine();
    h.docker.set(SOCK, onlineDocker({}, engine));
    const env = h.environments.create({ name: "alpha", endpoint: SOCK });
    await h.monitor.check(env);
    const { PostureEvaluator } = await import("./evaluator.ts");
    const evaluator = new PostureEvaluator({
      db: h.db,
      environments: h.environments,
      clients: h.clients,
      selfContainerId: null,
      log: () => {},
      debounce: { quietMs: 50, maxWaitMs: 200 },
    });
    stops.push(() => evaluator.stop());
    const spy = vi.spyOn(evaluator, "evaluate");
    await evaluator.syncWatchers();
    await waitFor(() => evaluator.watcherConnected(env.id), 2000, "events stream");
    // Connecting evaluates once (events may have been missed).
    await waitFor(() => spy.mock.calls.length === 1, 2000, "evaluation on connect");

    engine.add({ name: "web", ...HARDENED, privileged: true });
    for (const action of ["create", "start", "update"]) engine.emitEvent(action, "x");
    await waitFor(() => spy.mock.calls.length === 2, 2000, "one debounced evaluation");
    await new Promise((r) => setTimeout(r, 120));
    expect(spy).toHaveBeenCalledTimes(2);
    await waitFor(() => evaluator.state(env.id)?.subjects.has("web") === true, 2000, "web evaluated");

    engine.dropEvents();
    await waitFor(() => engine.eventsCalls === 2 && evaluator.watcherConnected(env.id), 5000, "reconnect");
    await waitFor(() => spy.mock.calls.length === 3, 2000, "evaluation after reconnect");
  });

  it("tells open pages about every container change, and evaluates only on the ones the rules see", async () => {
    const h = createHarness();
    const engine = new FakeEngine();
    h.docker.set(SOCK, onlineDocker({}, engine));
    const env = h.environments.create({ name: "alpha", endpoint: SOCK });
    await h.monitor.check(env);
    const { PostureEvaluator } = await import("./evaluator.ts");
    const evaluator = new PostureEvaluator({
      db: h.db,
      environments: h.environments,
      clients: h.clients,
      selfContainerId: null,
      log: () => {},
      debounce: { quietMs: 50, maxWaitMs: 200 },
    });
    stops.push(() => evaluator.stop());
    const changed = vi.fn();
    evaluator.onContainersChanged = changed;
    const spy = vi.spyOn(evaluator, "evaluate");
    await evaluator.syncWatchers();
    await waitFor(() => spy.mock.calls.length === 1 && changed.mock.calls.length === 1, 2000, "both on connect");
    expect(changed).toHaveBeenCalledWith(env.id);

    // A stop and a pause change the counts, not the rules' input: pages hear of it (once, debounced), posture doesn't run.
    for (const action of ["die", "stop", "pause"]) engine.emitEvent(action, "x");
    await waitFor(() => changed.mock.calls.length === 2, 2000, "one debounced change");
    await new Promise((r) => setTimeout(r, 150));
    expect(changed).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenCalledTimes(1);

    // A start is both.
    engine.emitEvent("start", "x");
    await waitFor(() => changed.mock.calls.length === 3 && spy.mock.calls.length === 2, 2000, "start: both");
  });

  it("the watcher backs off and stops cleanly", async () => {
    const engine = new FakeEngine();
    engine.failEvents = new Error("connect ECONNREFUSED");
    const onConnect = vi.fn();
    const watcher = new EventWatcher({ client: engine.client() as never, onEvent: () => {}, onConnect, minBackoffMs: 20, maxBackoffMs: 40 });
    watcher.start();
    await waitFor(() => engine.eventsCalls >= 3, 2000, "retries");
    engine.failEvents = null;
    await waitFor(() => onConnect.mock.calls.length === 1, 2000, "connected");
    await watcher.stop();
    await waitFor(() => engine.eventStreams.size === 0, 1000, "stream closed");
  });
});

describe("pre-deploy check", () => {
  const RISKY = "services:\n  web:\n    image: nginx:1.27\n    privileged: true\n    environment:\n      APP_SECRET: literal\n";

  async function stackSetup() {
    const s = await setup();
    const base = `/api/environments/${s.a.id}/stacks`;
    const sreq = (who: string, path: string, init: { method?: string; json?: unknown } = {}) =>
      s.h.request(s.h.app, `${base}${path}`, { ...init, cookie: s.cookie[who] });
    const res = await sreq("admin", "", { json: { name: "shop", composeYaml: RISKY } });
    const stack = (await json(res)).stack as { id: string };
    return { ...s, sreq, stack };
  }

  it("checks a saved stack (operators) and a draft (admins), using local image defaults", async () => {
    const { engine, sreq, stack } = await stackSetup();
    const check = (await json(await sreq("op", `/${stack.id}/check`, { method: "POST" }))).result;
    expect(check.findings.map((f: { ruleId: string; severity: string }) => `${f.ruleId}:${f.severity}`)).toEqual([
      "RP-C001:critical",
      "RP-C014:high",
      "RP-C009:medium",
      "RP-C010:low",
      "RP-C012:low",
      "RP-C018:low",
    ]);
    expect(check.imagesUnknown).toEqual(["web"]);
    expect(JSON.stringify(check)).not.toContain("literal\"");

    // The image is on the host: its user and healthcheck are known.
    engine.resources.addImage({ tags: ["nginx:1.27"], user: "", healthcheck: ["CMD", "true"] });
    const draft = (await json(await sreq("admin", "/check", { method: "POST", json: { stackId: stack.id, composeYaml: RISKY } }))).result;
    expect(draft.findings.map((f: { ruleId: string }) => f.ruleId)).toContain("RP-C008");
    expect(draft.findings.map((f: { ruleId: string }) => f.ruleId)).not.toContain("RP-C011");
    expect(draft.imagesUnknown).toEqual([]);

    expect((await sreq("op", "/check", { method: "POST", json: { name: "x", composeYaml: RISKY } })).status).toBe(403);
    expect((await sreq("viewer", `/${stack.id}/check`, { method: "POST" })).status).toBe(403);
  });

  it("deploy needs the current findings acknowledged, and the audit row records them", async () => {
    const { h, sreq, stack } = await stackSetup();
    const total = (await json(await sreq("admin", `/${stack.id}/check`, { method: "POST" }))).result.findings.length;
    expect(total).toBe(6);
    const refused = await sreq("admin", `/${stack.id}/deploy`, { json: {} });
    expect(refused.status).toBe(409);
    expect((await json(refused)).error.message).toMatch(/found 6 findings/);
    expect((await sreq("admin", `/${stack.id}/deploy`, { json: { acknowledgedFindings: 5 } })).status).toBe(409);
    expect((await sreq("admin", `/${stack.id}/deploy`, { json: { acknowledgedFindings: total } })).status).toBe(202);
    await waitFor(() => h.stacks.jobs.latest(stack.id)?.status !== "running", 3000, "deploy");

    const deploys = h.auditRows().filter((r) => r.action === "stacks.deploy");
    expect(deploys.map((r) => r.outcome)).toEqual(["error", "error", "success"]);
    expect(deploys[2]?.metadata).toMatchObject({ acknowledgedFindings: 6, findings: 6, findingsBySeverity: { critical: 1, high: 1, medium: 1, low: 3 } });

    // Operators redeploy the same file: same acknowledgment.
    expect((await sreq("op", `/${stack.id}/redeploy`, { json: {} })).status).toBe(409);
    expect((await sreq("op", `/${stack.id}/redeploy`, { json: { acknowledgedFindings: 6 } })).status).toBe(202);
  });

  it("a clean file deploys without an acknowledgment", async () => {
    const { sreq } = await stackSetup();
    const clean =
      'services:\n  web:\n    image: nginx:1.27\n    user: "1000"\n    read_only: true\n    mem_limit: 64m\n    cpus: "0.5"\n    security_opt: [no-new-privileges:true]\n    healthcheck:\n      test: ["CMD", "true"]\n';
    const created = (await json(await sreq("admin", "", { json: { name: "clean", composeYaml: clean } }))).stack;
    expect((await json(await sreq("admin", `/${created.id}/check`, { method: "POST" }))).result.findings).toEqual([]);
    expect((await sreq("admin", `/${created.id}/deploy`, { json: {} })).status).toBe(202);
  });
});

describe("pacing on agent hosts", () => {
  /**
   * Wraps a Docker client to record every request: when it started and how
   * many were open at once. Each answer takes a moment, as over a tunnel.
   */
  function recorded(client: object) {
    const starts: number[] = [];
    let open = 0;
    let maxOpen = 0;
    const HANDLES = new Set(["getContainer", "getImage", "getNetwork", "getVolume", "getExec"]);
    const wrap = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(t, prop, receiver) {
          const value = Reflect.get(t, prop, receiver) as unknown;
          if (typeof value !== "function") return value;
          const fn = value as (...args: unknown[]) => unknown;
          if (typeof prop === "string" && HANDLES.has(prop)) return (...args: unknown[]) => wrap(fn.apply(t, args) as object);
          return async (...args: unknown[]) => {
            starts.push(performance.now());
            open += 1;
            maxOpen = Math.max(maxOpen, open);
            try {
              await new Promise((r) => setTimeout(r, 1));
              return await fn.apply(t, args);
            } finally {
              open -= 1;
            }
          };
        },
      });
    return { client: wrap(client), starts, maxOpen: () => maxOpen };
  }

  async function host(type: "agent" | "local", count: number) {
    const h = createHarness();
    const engine = new FakeEngine();
    for (let i = 0; i < count; i++) engine.add({ id: `f${i.toString(16).padStart(63, "0")}`, name: `svc-${i}`, ...HARDENED, privileged: i % 50 === 0 });
    const docker = onlineDocker({}, engine);
    h.docker.set(SOCK, docker);
    // Only this evaluator's requests are recorded (the harness's health checks use the same host).
    const rec = recorded(docker);
    const clients = { get: () => rec.client } as unknown as typeof h.clients;
    const env = h.environments.create({ name: "edge", endpoint: SOCK });
    if (type === "agent") h.db.update(schema.environments).set({ type: "agent" }).where(eq(schema.environments.id, env.id)).run();
    const { PostureEvaluator } = await import("./evaluator.ts");
    // Narrower than the inspect pool (8 wide), so the cap seen is the pacer's.
    const pace = { inFlight: 4, perSecond: 2000, burst: 40 };
    const evaluator = new PostureEvaluator({ db: h.db, environments: h.environments, clients, selfContainerId: null, log: () => {}, agentPace: pace });
    stops.push(() => evaluator.stop());
    return { h, env, evaluator, rec, pace };
  }

  it("keeps an agent's requests under its in-flight cap and rate, on a host with hundreds of containers", async () => {
    const { env, evaluator, rec, pace } = await host("agent", 500);
    await evaluator.evaluate(env.id);

    const state = evaluator.state(env.id);
    expect(state?.error).toBeNull();
    expect(state?.containers).toEqual({ running: 500, total: 500 });
    expect(state?.subjects.size).toBe(500);
    expect([...(state?.subjects.values() ?? [])].filter((s) => s.violations.has("RP-C001"))).toHaveLength(10);

    // Every request was paced: never more than the cap open, and no window above the burst plus the rate.
    expect(rec.starts.length).toBeGreaterThan(1000);
    expect(rec.maxOpen()).toBeLessThanOrEqual(pace.inFlight);
    const starts = [...rec.starts].sort((a, b) => a - b);
    starts.forEach((from, i) => {
      // Every window of up to 50 ms that opens on a request.
      const window = starts.slice(i).filter((t) => t - from <= 50);
      const span = (window.at(-1) ?? from) - from;
      // 2 ms of slack: a request starts a moment after the pacer lets it go.
      expect(window.length).toBeLessThanOrEqual(pace.burst + (pace.perSecond * (span + 2)) / 1000);
    });
  });

  it("leaves a local socket unpaced", async () => {
    const { env, evaluator, rec } = await host("local", 200);
    await evaluator.evaluate(env.id);
    expect(evaluator.state(env.id)?.containers).toEqual({ running: 200, total: 200 });
    // The inspect pool's 8 workers, all open at once.
    expect(rec.maxOpen()).toBe(8);
  });
});

describe("accepting several findings at once", () => {
  const reason = "Internal batch host, no inbound traffic";

  it("takes one reason and expiry for all, with a result and an audit row for each", async () => {
    const { h, a, engine, evaluate, find, req } = await setup();
    engine.add({ name: "one", ...HARDENED, privileged: true });
    engine.add({ name: "two", ...HARDENED, privileged: true });
    await evaluate();
    const [one, two] = [await find("RP-C001", "one"), await find("RP-C001", "two")];
    const res = await req("admin", "/findings/bulk-accept", { json: { ids: [one?.id, two?.id], reason, days: 30 } });
    expect(res.status).toBe(200);
    const { result } = await json(res);
    expect(result.counts).toEqual({ done: 2, skipped: 0, failed: 0 });
    expect(result.results).toEqual([
      { id: one?.id, name: "RP-C001 one", status: "done", reason: null },
      { id: two?.id, name: "RP-C001 two", status: "done", reason: null },
    ]);
    const until = new Date(h.clock.now + 30 * DAY).toISOString();
    for (const subject of ["one", "two"]) expect(await find("RP-C001", subject)).toMatchObject({ status: "accepted", reason, acceptedUntil: until });

    const rows = h.auditRows().filter((r) => r.action.startsWith("posture.accept") || r.action === "posture.bulk_accept");
    expect(rows.map((r) => [r.action, r.outcome])).toEqual([["posture.accept", "success"], ["posture.accept", "success"], ["posture.bulk_accept", "success"]]);
    expect(rows[0]).toMatchObject({ targetType: "finding", targetRef: one?.id, envId: a.id, userId: rows[2]?.userId, ip: rows[2]?.ip });
    expect(rows[0]?.metadata).toMatchObject({ ruleId: "RP-C001", subject: "one", severity: "critical", from: "open", days: 30, reason, acceptedUntil: until });
    expect(rows[2]?.metadata).toMatchObject({ bulk: rows[0]?.metadata.bulk, days: 30, reason, total: 2, done: 2, skipped: 0, failed: 0 });
  });

  it("leaves accepted, fixed and unknown findings alone and says so", async () => {
    const { h, b, engine, evaluate, find, req } = await setup();
    for (const name of ["kept", "gone", "open"]) engine.add({ name, ...HARDENED, privileged: true });
    await evaluate();
    const [kept, gone, open] = [await find("RP-C001", "kept"), await find("RP-C001", "gone"), await find("RP-C001", "open")];
    expect((await req("admin", `/findings/${kept?.id}/accept`, { json: { reason: "Reviewed by the platform team", days: 365 } })).status).toBe(200);
    h.db.update(schema.findings).set({ status: "fixed" }).where(eq(schema.findings.id, gone?.id)).run();
    const unknown = "11111111-1111-4111-8111-111111111111";
    // A finding of another environment is as unknown as one that doesn't exist.
    h.db.insert(schema.findings).values({ ...(h.db.select().from(schema.findings).where(eq(schema.findings.id, open?.id)).get() as typeof schema.findings.$inferSelect), id: "22222222-2222-4222-8222-222222222222", environmentId: b.id }).run();
    const { result } = await json(await req("admin", "/findings/bulk-accept", { json: { ids: [kept?.id, gone?.id, open?.id, unknown, "22222222-2222-4222-8222-222222222222"], reason, days: 30 } }));
    expect(result.results.map((r: any) => [r.status, r.reason])).toEqual([
      ["skipped", "Already accepted"],
      ["skipped", "Already fixed"],
      ["done", null],
      ["skipped", "No longer there"],
      ["skipped", "No longer there"],
    ]);
    // The earlier acceptance keeps its own reason and expiry.
    expect(await find("RP-C001", "kept")).toMatchObject({ reason: "Reviewed by the platform team" });
    expect(h.auditRows().filter((r) => r.action === "posture.accept" && r.metadata.skipped).map((r) => r.outcome)).toEqual(["error", "error", "error", "error"]);
  });

  it("needs posture:accept there, a reason, and 1 to 500 findings", async () => {
    const { engine, evaluate, find, req } = await setup();
    engine.add({ name: "one", ...HARDENED, privileged: true });
    await evaluate();
    const id = (await find("RP-C001", "one"))?.id;
    for (const who of ["op", "viewer", "bAdmin"]) expect((await req(who, "/findings/bulk-accept", { json: { ids: [id], reason } })).status, who).toBe(403);
    expect((await req("admin", "/findings/bulk-accept", { json: { ids: [id], reason: "because" } })).status).toBe(400);
    expect((await req("admin", "/findings/bulk-accept", { json: { ids: [], reason } })).status).toBe(400);
    expect((await req("admin", "/findings/bulk-accept", { json: { ids: Array.from({ length: 501 }, () => crypto.randomUUID()), reason } })).status).toBe(400);
    expect((await find("RP-C001", "one"))?.status).toBe("open");
  });
});
