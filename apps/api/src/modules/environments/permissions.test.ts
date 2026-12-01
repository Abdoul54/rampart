import { schema } from "@bulkhead/db";
import type { Role } from "@bulkhead/shared";
import { describe, expect, it } from "vitest";
import { createHarness, errno, failingDocker, type Harness, onlineDocker } from "../../test/harness.ts";

const SOCK = "unix:///var/run/docker.sock";
const PROXY = "tcp://socket-proxy:2375";

/** Two environments, and signed-in users with the given grants. */
async function setup(users: Record<string, { role: Role; env?: "a" | "b" }[]>) {
  const h = createHarness();
  h.docker.set(SOCK, onlineDocker());
  const a = h.environments.create({ name: "alpha", endpoint: SOCK });
  const b = h.environments.create({ name: "bravo", endpoint: PROXY });
  const envIds = { a: a.id, b: b.id };
  const cookies: Record<string, string> = {};
  for (const [name, grants] of Object.entries(users)) {
    await h.createUser(`${name}@example.com`, grants.map((g) => ({ role: g.role, ...(g.env ? { environmentId: envIds[g.env] } : {}) })));
    cookies[name] = (await h.login(`${name}@example.com`)).cookie;
  }
  await h.monitor.checkAll();
  return { h, a, b, cookies };
}

const json = async (res: Response) => (await res.json()) as Record<string, any>;

describe("environments: read access", () => {
  it("lets every role list and read environments", async () => {
    const { h, a, cookies } = await setup({ admin: [{ role: "admin" }], op: [{ role: "operator" }], viewer: [{ role: "viewer" }] });
    for (const who of ["admin", "op", "viewer"]) {
      const list = await h.request(h.app, "/api/environments", { cookie: cookies[who] });
      expect(list.status).toBe(200);
      expect((await json(list)).environments.map((e: { name: string }) => e.name)).toEqual(["alpha", "bravo"]);
      expect((await h.request(h.app, `/api/environments/${a.id}`, { cookie: cookies[who] })).status).toBe(200);
    }
  });

  it("filters the list and denies other environments for scoped grants", async () => {
    const { h, a, b, cookies } = await setup({ scoped: [{ role: "viewer", env: "a" }] });
    const list = await json(await h.request(h.app, "/api/environments", { cookie: cookies.scoped }));
    expect(list.environments.map((e: { id: string }) => e.id)).toEqual([a.id]);
    expect((await h.request(h.app, `/api/environments/${a.id}`, { cookie: cookies.scoped })).status).toBe(200);
    expect((await h.request(h.app, `/api/environments/${b.id}`, { cookie: cookies.scoped })).status).toBe(403);
    // No existence oracle: unknown ids look the same as forbidden ones.
    expect((await h.request(h.app, "/api/environments/nope", { cookie: cookies.scoped })).status).toBe(403);
  });

  it("returns an empty list to a user with no grants, and 401 when signed out", async () => {
    const { h, cookies } = await setup({ nobody: [] });
    expect((await json(await h.request(h.app, "/api/environments", { cookie: cookies.nobody }))).environments).toEqual([]);
    expect((await h.request(h.app, "/api/environments")).status).toBe(401);
  });

  it("never returns the raw endpoint or raw connection errors to non-admins", async () => {
    const { h, b, cookies } = await setup({ admin: [{ role: "admin" }], viewer: [{ role: "viewer" }] });
    const asViewer = await json(await h.request(h.app, "/api/environments", { cookie: cookies.viewer }));
    for (const env of asViewer.environments) {
      expect(env).not.toHaveProperty("endpoint");
      expect(env.endpointKind).toMatch(/socket|tcp/);
    }
    const bravo = asViewer.environments.find((e: { id: string }) => e.id === b.id);
    expect(bravo.health.error).toEqual({ code: "unreachable" });
    const text = JSON.stringify(asViewer);
    expect(text).not.toContain("socket-proxy");
    expect(text).not.toContain("/var/run/docker.sock");

    const asAdmin = await json(await h.request(h.app, `/api/environments/${b.id}`, { cookie: cookies.admin }));
    expect(asAdmin.environment.endpoint).toBe(PROXY);
    expect(asAdmin.environment.health.error.message).toContain("ECONNREFUSED");
  });

  it("lets readers trigger a check, scoped to environments they can read", async () => {
    const { h, a, b, cookies } = await setup({ scoped: [{ role: "viewer", env: "a" }] });
    const res = await h.request(h.app, `/api/environments/${a.id}/check`, { method: "POST", cookie: cookies.scoped });
    expect(res.status).toBe(200);
    expect((await json(res)).health.status).toBe("online");
    expect((await h.request(h.app, `/api/environments/${b.id}/check`, { method: "POST", cookie: cookies.scoped })).status).toBe(403);
  });
});

describe("environments: manage access (global admins only)", () => {
  const writes = (ids: { a: string }) => [
    { path: "/api/environments", method: "POST", json: { name: "x", endpoint: SOCK } },
    { path: `/api/environments/${ids.a}`, method: "PATCH", json: { name: "renamed" } },
    { path: `/api/environments/${ids.a}`, method: "DELETE", json: { confirmName: "alpha" } },
    { path: "/api/environments/test-connection", method: "POST", json: { endpoint: SOCK } },
    { path: "/api/environments/suggested-endpoint", method: "GET" },
  ];

  it("denies operators, viewers and environment-scoped admins", async () => {
    const { h, a, cookies } = await setup({
      op: [{ role: "operator" }],
      viewer: [{ role: "viewer" }],
      scopedAdmin: [{ role: "admin", env: "a" }],
    });
    for (const who of ["op", "viewer", "scopedAdmin"]) {
      for (const w of writes({ a: a.id })) {
        const res = await h.request(h.app, w.path, { method: w.method, cookie: cookies[who], ...(w.json ? { json: w.json } : {}) });
        expect(res.status, `${who} ${w.method} ${w.path}`).toBe(403);
      }
    }
    expect(h.environments.require(a.id).name).toBe("alpha");
  });

  it("lets a global admin create, update and delete, and audits each change", async () => {
    const { h, cookies } = await setup({ admin: [{ role: "admin" }] });
    const created = await h.request(h.app, "/api/environments", {
      json: { name: "charlie", endpoint: "/var/run/docker.sock" },
      cookie: cookies.admin,
    });
    expect(created.status).toBe(201);
    const env = (await json(created)).environment;
    expect(env.endpoint).toBe(SOCK); // normalised

    const updated = await h.request(h.app, `/api/environments/${env.id}`, {
      method: "PATCH",
      json: { name: "charlie-2" },
      cookie: cookies.admin,
    });
    expect((await json(updated)).environment.name).toBe("charlie-2");

    const deleted = await h.request(h.app, `/api/environments/${env.id}`, {
      method: "DELETE",
      json: { confirmName: "charlie-2" },
      cookie: cookies.admin,
    });
    expect(deleted.status).toBe(200);

    const rows = h.auditRows().filter((r) => r.action.startsWith("environments."));
    expect(rows.map((r) => [r.action, r.targetRef, r.envId])).toEqual([
      ["environments.create", env.id, env.id],
      ["environments.update", env.id, env.id],
      ["environments.delete", env.id, env.id],
    ]);
    expect(rows[1]?.metadata).toMatchObject({ previousName: "charlie", changed: ["name"] });
  });

  it("requires the exact name to delete, and removes scoped grants with it", async () => {
    const { h, a, cookies } = await setup({ admin: [{ role: "admin" }], scoped: [{ role: "viewer", env: "a" }] });
    for (const confirmName of ["", "Alpha", "alpha "]) {
      const res = await h.request(h.app, `/api/environments/${a.id}`, { method: "DELETE", json: { confirmName }, cookie: cookies.admin });
      expect(res.status, JSON.stringify(confirmName)).toBe(400);
    }
    expect(h.environments.get(a.id)).toBeDefined();

    const res = await h.request(h.app, `/api/environments/${a.id}`, { method: "DELETE", json: { confirmName: "alpha" }, cookie: cookies.admin });
    expect(res.status).toBe(200);
    expect(h.environments.get(a.id)).toBeUndefined();
    expect(h.db.select().from(schema.userRoles).all().filter((g) => g.environmentId === a.id)).toEqual([]);
  });

  it("rejects duplicate names regardless of case, and unsupported endpoints", async () => {
    const { h, cookies } = await setup({ admin: [{ role: "admin" }] });
    const dup = await h.request(h.app, "/api/environments", { json: { name: "ALPHA", endpoint: SOCK }, cookie: cookies.admin });
    expect(dup.status).toBe(409);
    for (const endpoint of [
      "https://docker.example.com:2376",
      "ssh://root@host",
      "tcp://user:pass@host:2375",
      "relative/docker.sock",
      "unix:///var/run/../../etc/passwd",
      "tcp://host:99999",
    ]) {
      const res = await h.request(h.app, "/api/environments", { json: { name: "x", endpoint }, cookie: cookies.admin });
      expect(res.status, endpoint).toBe(400);
    }
  });
});

describe("POST /api/environments/test-connection", () => {
  it("probes without saving and returns raw details to admins", async () => {
    const { h, cookies } = await setup({ admin: [{ role: "admin" }] });
    h.docker.set("unix:///run/denied.sock", failingDocker(errno("EACCES", "connect EACCES /run/denied.sock")));
    const res = await h.request(h.app, "/api/environments/test-connection", {
      json: { endpoint: "/run/denied.sock" },
      cookie: cookies.admin,
    });
    const { result } = await json(res);
    expect(result.status).toBe("offline");
    expect(result.error).toEqual({ code: "permission_denied", message: "connect EACCES /run/denied.sock" });
    expect(h.environments.list()).toHaveLength(2);
  });

  it("is rate-limited to 10 per minute per user", async () => {
    const { h, cookies } = await setup({ admin: [{ role: "admin" }], admin2: [{ role: "admin" }] });
    const test = (cookie: string | undefined) =>
      h.request(h.app, "/api/environments/test-connection", { json: { endpoint: SOCK }, cookie });

    for (let i = 0; i < 10; i++) expect((await test(cookies.admin)).status).toBe(200);
    const limited = await test(cookies.admin);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
    expect((await json(limited)).error.code).toBe("rate_limited");

    // Per user, and the window resets.
    expect((await test(cookies.admin2)).status).toBe(200);
    h.clock.now += 60_000;
    expect((await test(cookies.admin)).status).toBe(200);
  });
});
