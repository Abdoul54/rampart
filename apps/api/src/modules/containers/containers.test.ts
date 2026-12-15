import type { Role } from "@rampart/shared";
import { describe, expect, it } from "vitest";
import { createHarness, dockerHttpError, errno, failingDocker, FakeEngine, onlineDocker } from "../../test/harness.ts";

const SOCK_A = "unix:///var/run/a.sock";
const SOCK_B = "unix:///var/run/b.sock";
const DB_URL = "postgres://shop:Pg-s3cret-42@db:5432/shop";

type Grant = { role: Role; env?: "a" | "b" };

async function setup(users: Record<string, Grant[]>, opts: { selfContainerId?: string } = {}) {
  const h = createHarness(opts);
  const engine = new FakeEngine();
  const web = engine.add({
    name: "shop-web-1",
    image: "ghcr.io/acme/shop:1.4.2",
    labels: { "com.docker.compose.project": "shop", "traefik.http.middlewares.auth.basicauth.users": "admin:$apr1$hash" },
    env: [`DATABASE_URL=${DB_URL}`, "STRIPE_SECRET_KEY=sk_live_abc123", "NODE_ENV=production"],
    cmd: ["node", "server.js", "--session-secret=cmd-secret-1"],
    entrypoint: ["/docker-entrypoint.sh", "--api-token", "entry-secret-2"],
    healthcheck: ["CMD-SHELL", "curl -fsS http://monitor:hc-secret-3@localhost:3000/health || exit 1"],
    health: "healthy",
    status: "Up 3 hours (healthy)",
    ports: [
      { IP: "0.0.0.0", PrivatePort: 3000, PublicPort: 8080, Type: "tcp" },
      { IP: "::", PrivatePort: 3000, PublicPort: 8080, Type: "tcp" },
      { PrivatePort: 9229, Type: "tcp" },
    ],
  });
  const db = engine.add({ name: "shop-db-1", image: "postgres:17", state: "exited", labels: { "com.docker.compose.project": "shop" }, status: "Exited (0) 2 days ago" });
  const self = engine.add({ name: "rampart", image: "rampart:dev", labels: { "rampart.self": "true" } });
  const lone = engine.add({ name: "lone", image: "redis:7", status: "Up 2 minutes (unhealthy)" });

  h.docker.set(SOCK_A, onlineDocker({}, engine));
  h.docker.set(SOCK_B, onlineDocker({}, new FakeEngine()));
  const a = h.environments.create({ name: "alpha", endpoint: SOCK_A });
  const b = h.environments.create({ name: "bravo", endpoint: SOCK_B });
  const ids = { a: a.id, b: b.id };

  const cookies: Record<string, string> = {};
  for (const [name, grants] of Object.entries(users)) {
    await h.createUser(`${name}@example.com`, grants.map((g) => ({ role: g.role, ...(g.env ? { environmentId: ids[g.env] } : {}) })));
    cookies[name] = (await h.login(`${name}@example.com`)).cookie;
  }
  const base = `/api/environments/${a.id}/containers`;
  return { h, engine, a, b, base, cookies, c: { web, db, self, lone } };
}

const json = async (res: Response) => (await res.json()) as Record<string, any>;
const ALL_ROLES = { admin: [{ role: "admin" }], op: [{ role: "operator" }], viewer: [{ role: "viewer" }] } satisfies Record<string, Grant[]>;

describe("container list", () => {
  it("maps live Docker data for every role", async () => {
    const { h, base, cookies, c } = await setup(ALL_ROLES);
    for (const who of ["admin", "op", "viewer"]) {
      expect((await h.request(h.app, base, { cookie: cookies[who] })).status).toBe(200);
    }
    const { containers } = await json(await h.request(h.app, base, { cookie: cookies.viewer }));
    expect(containers.map((x: { name: string }) => x.name)).toEqual(["lone", "rampart", "shop-db-1", "shop-web-1"]);
    const web = containers.find((x: { id: string }) => x.id === c.web);
    expect(web).toMatchObject({
      name: "shop-web-1",
      image: "ghcr.io/acme/shop:1.4.2",
      state: "running",
      status: "Up 3 hours (healthy)",
      stack: "shop",
      health: "healthy",
      isSelf: false,
      // IPv4 + IPv6 bindings collapse into one mapping.
      ports: [
        { ip: "0.0.0.0", privatePort: 3000, publicPort: 8080, type: "tcp" },
        { ip: null, privatePort: 9229, publicPort: null, type: "tcp" },
      ],
    });
    expect(containers.find((x: { id: string }) => x.id === c.lone).health).toBe("unhealthy"); // from status text
    expect(containers.find((x: { id: string }) => x.id === c.db)).toMatchObject({ state: "exited", health: null });
    expect(containers.find((x: { id: string }) => x.id === c.self).isSelf).toBe(true);
    // The list never carries env vars.
    expect(JSON.stringify(containers)).not.toContain("Pg-s3cret-42");
  });

  it("is scoped per environment and 503s when Docker is down", async () => {
    const { h, a, b, cookies } = await setup({ scoped: [{ role: "viewer", env: "a" }], admin: [{ role: "admin" }] });
    expect((await h.request(h.app, `/api/environments/${a.id}/containers`, { cookie: cookies.scoped })).status).toBe(200);
    expect((await h.request(h.app, `/api/environments/${b.id}/containers`, { cookie: cookies.scoped })).status).toBe(403);
    expect((await h.request(h.app, `/api/environments/${a.id}/containers`)).status).toBe(401);

    h.docker.set(SOCK_A, failingDocker(errno("ECONNREFUSED")));
    const down = await h.request(h.app, `/api/environments/${a.id}/containers`, { cookie: cookies.admin });
    expect(down.status).toBe(503);
    expect((await json(down)).error.code).toBe("docker_unavailable");
  });
});

describe("container detail and secret redaction", () => {
  it("redacts secrets for every role, everywhere in the response", async () => {
    const { h, base, cookies, c } = await setup(ALL_ROLES);
    for (const who of ["admin", "op", "viewer"]) {
      const res = await h.request(h.app, `${base}/${c.web}`, { cookie: cookies[who] });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const text = await res.text();
      for (const secret of ["Pg-s3cret-42", "sk_live_abc123", "cmd-secret-1", "entry-secret-2", "hc-secret-3", "$apr1$hash", "log-driver-secret-value"]) {
        expect(text, `${who}: ${secret}`).not.toContain(secret);
      }
      const { container } = JSON.parse(text);
      expect(container.env).toEqual([
        { name: "DATABASE_URL", value: "postgres://shop:••••••@db:5432/shop", redacted: true },
        { name: "STRIPE_SECRET_KEY", value: "••••••", redacted: true },
        { name: "NODE_ENV", value: "production", redacted: false },
      ]);
      expect(container.inspect.Config.Healthcheck.Test[1]).toContain("http://monitor:••••••@localhost");
    }
  });

  it("returns a reduced view", async () => {
    const { h, base, cookies, c } = await setup({ viewer: [{ role: "viewer" }] });
    const { container } = await json(await h.request(h.app, `${base}/shop-web-1`, { cookie: cookies.viewer }));
    expect(container).toMatchObject({
      id: c.web,
      name: "shop-web-1",
      stack: "shop",
      restartPolicy: { name: "unless-stopped", maxRetries: 0 },
      ports: [{ privatePort: 80, publicPort: 8080 }],
      mounts: [{ type: "volume", name: "data", destination: "/data", readOnly: false }],
      networks: [{ name: "bridge", ipAddress: "172.17.0.2" }],
      state: { status: "running", finishedAt: null, health: { status: "healthy" } },
    });
    expect((await h.request(h.app, `${base}/does-not-exist`, { cookie: cookies.viewer })).status).toBe(404);
  });
});

describe("revealing a secret", () => {
  it("returns one value to containers:manage, with no-store, and audits the name only", async () => {
    const { h, base, cookies, c } = await setup(ALL_ROLES);
    const reveal = (who: string, name: string) => h.request(h.app, `${base}/${c.web}/env/reveal`, { json: { name }, cookie: cookies[who] });

    expect((await reveal("viewer", "DATABASE_URL")).status).toBe(403);
    expect((await reveal("op", "DATABASE_URL")).status).toBe(403);

    const res = await reveal("admin", "DATABASE_URL");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await json(res)).toEqual({ name: "DATABASE_URL", value: DB_URL });

    const rows = h.auditRows().filter((r) => r.action === "containers.reveal_env");
    expect(rows.map((r) => r.metadata.outcome)).toEqual(["failure", "failure", "success"]);
    const ok = rows.at(-1);
    expect(ok).toMatchObject({ targetType: "container", targetRef: c.web, metadata: { variable: "DATABASE_URL", name: "shop-web-1", image: "ghcr.io/acme/shop:1.4.2" } });
    expect(JSON.stringify(h.auditRows())).not.toContain("Pg-s3cret-42");

    expect((await reveal("admin", "NOPE")).status).toBe(404);
  });
});

describe("lifecycle actions", () => {
  it("allows start/stop/restart/kill for operators and admins, not viewers", async () => {
    const { h, engine, base, cookies, c } = await setup(ALL_ROLES);
    for (const action of ["start", "stop", "restart", "kill"]) {
      expect((await h.request(h.app, `${base}/${c.web}/${action}`, { json: {}, cookie: cookies.viewer })).status, `viewer ${action}`).toBe(403);
      for (const who of ["op", "admin"]) {
        const res = await h.request(h.app, `${base}/${c.web}/${action}`, { json: {}, cookie: cookies[who] });
        expect(res.status, `${who} ${action}`).toBe(200);
      }
    }
    expect(engine.calls.filter((x) => x.id === c.web).map((x) => x.op)).toEqual(["start", "start", "stop", "stop", "restart", "restart", "kill", "kill"]);
    expect(engine.calls.find((x) => x.op === "kill")?.opts).toEqual({ signal: "SIGKILL" });
  });

  it("audits each action with the container name and image", async () => {
    const { h, base, cookies, c } = await setup({ op: [{ role: "operator" }] });
    await h.request(h.app, `${base}/${c.web}/restart`, { json: {}, cookie: cookies.op });
    expect(h.auditRows().at(-1)).toMatchObject({
      action: "containers.restart",
      targetType: "container",
      targetRef: c.web,
      metadata: { name: "shop-web-1", image: "ghcr.io/acme/shop:1.4.2", outcome: "success", changed: true },
    });
  });

  it("treats Docker's 304 (already started) as success without change", async () => {
    const { h, engine, base, cookies, c } = await setup({ op: [{ role: "operator" }] });
    engine.failNext.set("start", dockerHttpError(304, "container already started"));
    const res = await h.request(h.app, `${base}/${c.web}/start`, { json: {}, cookie: cookies.op });
    expect(await json(res)).toMatchObject({ changed: false });
  });

  it("respects environment-scoped grants", async () => {
    const { h, a, b, cookies, c } = await setup({ scopedOp: [{ role: "operator", env: "a" }] });
    expect((await h.request(h.app, `/api/environments/${a.id}/containers/${c.web}/stop`, { json: {}, cookie: cookies.scopedOp })).status).toBe(200);
    expect((await h.request(h.app, `/api/environments/${b.id}/containers/${c.web}/stop`, { json: {}, cookie: cookies.scopedOp })).status).toBe(403);
  });
});

describe("remove", () => {
  it("is admin-only and needs the exact name", async () => {
    const { h, engine, base, cookies, c } = await setup(ALL_ROLES);
    const remove = (who: string, body: Record<string, unknown>) => h.request(h.app, `${base}/${c.db}`, { method: "DELETE", json: body, cookie: cookies[who] });

    expect((await remove("op", { confirmName: "shop-db-1" })).status).toBe(403);
    expect((await remove("viewer", { confirmName: "shop-db-1" })).status).toBe(403);
    expect((await remove("admin", {})).status).toBe(400);
    for (const confirmName of ["", "shop-db", "SHOP-DB-1", c.db]) {
      expect((await remove("admin", { confirmName })).status, confirmName).toBe(400);
    }
    expect(engine.containers.has(c.db)).toBe(true);

    const ok = await remove("admin", { confirmName: "shop-db-1", force: true, removeVolumes: true });
    expect(ok.status).toBe(200);
    expect(engine.calls.at(-1)).toEqual({ id: c.db, op: "remove", opts: { force: true, v: true } });
    expect(engine.containers.has(c.db)).toBe(false);
    expect(h.auditRows().at(-1)).toMatchObject({
      action: "containers.remove",
      metadata: { name: "shop-db-1", image: "postgres:17", force: true, removeVolumes: true, outcome: "success" },
    });
  });

  it("passes Docker's 409 through (running container without force)", async () => {
    const { h, engine, base, cookies, c } = await setup({ admin: [{ role: "admin" }] });
    engine.failNext.set("remove", dockerHttpError(409, "cannot remove a running container"));
    const res = await h.request(h.app, `${base}/${c.web}`, { method: "DELETE", json: { confirmName: "shop-web-1" }, cookie: cookies.admin });
    expect(res.status).toBe(409);
    expect((await json(res)).error.message).toContain("running container");
  });
});

describe("Rampart's own container", () => {
  it("refuses stop/restart/kill/remove without force (label), allows start", async () => {
    const { h, engine, base, cookies, c } = await setup({ admin: [{ role: "admin" }] });
    for (const action of ["stop", "restart", "kill"]) {
      const res = await h.request(h.app, `${base}/${c.self}/${action}`, { json: {}, cookie: cookies.admin });
      expect(res.status, action).toBe(409);
      expect((await json(res)).error.message).toContain("Rampart's own container");
    }
    const remove = await h.request(h.app, `${base}/${c.self}`, { method: "DELETE", json: { confirmName: "rampart" }, cookie: cookies.admin });
    expect(remove.status).toBe(409);
    expect(engine.calls.filter((x) => x.id === c.self)).toEqual([]);

    expect((await h.request(h.app, `${base}/${c.self}/start`, { json: {}, cookie: cookies.admin })).status).toBe(200);
    const forced = await h.request(h.app, `${base}/${c.self}/stop`, { json: { force: true }, cookie: cookies.admin });
    expect(forced.status).toBe(200);
    expect(h.auditRows().at(-1)?.metadata).toMatchObject({ force: true, outcome: "success" });
  });

  it("never treats an agent as Rampart's own container: no warning, no force needed", async () => {
    const { h, engine, base, cookies } = await setup({ admin: [{ role: "admin" }] });
    const agent = engine.add({
      name: "rampart-agent",
      image: "docker.io/lo119/rampart-agent:0.7",
      labels: { "rampart.self": "true", "rampart.component": "agent" },
    });
    const proxy = engine.add({ name: "socket-proxy", image: "rampart-socket-proxy:dev", labels: { "rampart.self": "true", "rampart.component": "socket-proxy" } });
    const { containers } = await json(await h.request(h.app, base, { cookie: cookies.admin }));
    expect(containers.find((x: { id: string }) => x.id === agent).isSelf).toBe(false);
    expect(containers.find((x: { id: string }) => x.id === proxy).isSelf).toBe(true);
    const detail = await json(await h.request(h.app, `${base}/${agent}`, { cookie: cookies.admin }));
    expect(detail.container.isSelf).toBe(false);
    const res = await h.request(h.app, `${base}/${agent}/restart`, { json: {}, cookie: cookies.admin });
    expect(res.status).toBe(200);
    expect(engine.calls.filter((x) => x.id === agent).map((x) => x.op)).toContain("restart");
  });

  it("recognises it by container id when the label is missing", async () => {
    const engineId = "e".repeat(64);
    const { h, base, cookies } = await setup({ op: [{ role: "operator" }] }, { selfContainerId: engineId });
    const env = h.environments.list().find((e) => e.name === "alpha");
    const engine = new FakeEngine();
    engine.add({ id: engineId, name: "renamed-rampart" });
    h.docker.set(SOCK_A, onlineDocker({}, engine));
    h.clients.forget(env?.id ?? "");
    const res = await h.request(h.app, `${base}/${engineId}/stop`, { json: {}, cookie: cookies.op });
    expect(res.status).toBe(409);
  });
});

describe("stats endpoints", () => {
  it("serves list stats from the shared sample and a full snapshot", async () => {
    const { h, engine, base, cookies, c } = await setup({ viewer: [{ role: "viewer" }] });
    const list = await json(await h.request(h.app, `${base}/stats`, { cookie: cookies.viewer }));
    expect(Object.keys(list.stats).sort()).toEqual([c.web, c.self, c.lone].sort());
    await h.request(h.app, `${base}/stats`, { cookie: cookies.viewer });
    expect(engine.statsCalls).toBe(3); // second request reused the sample

    const one = await json(await h.request(h.app, `${base}/${c.web}/stats`, { cookie: cookies.viewer }));
    expect(one.stats).toMatchObject({ cpuPercent: 5, memoryUsed: 200 * 1024 ** 2, networkRx: 1000, blockWrite: 20, pids: 4 });
  });
});
