import { can, type Permission, type RoleAssignment } from "@rampart/shared";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createHarness } from "../test/harness.ts";
import type { AppEnv, SessionUser } from "./context.ts";
import { onError } from "./errors.ts";
import { isGuard, requireAuth, requirePermission } from "./rbac.ts";

const alice: SessionUser = { id: "u-alice", name: "Alice", email: "alice@example.com" };
const global = (role: RoleAssignment["role"]): RoleAssignment => ({ role, environmentId: null });
const scoped = (role: RoleAssignment["role"], environmentId: string): RoleAssignment => ({
  role,
  environmentId,
});

/** Minimal app: a stub session middleware, then the guard under test. */
function guardedApp(user: SessionUser | null, roles: RoleAssignment[]) {
  const app = new Hono<AppEnv>();
  app.onError(onError);
  app.use(async (c, next) => {
    c.set("user", user);
    c.set("roles", roles);
    await next();
  });
  app.post("/users", requirePermission("users:manage"), (c) => c.json({ ok: true }));
  app.post("/envs/:envId/users", requirePermission("users:manage", { envParam: "envId" }), (c) =>
    c.json({ ok: true }),
  );
  app.get("/me", requireAuth(), (c) => c.json({ ok: true }));
  return app;
}

describe("can()", () => {
  it("grants a permission to a role listed for it", () => {
    expect(can([global("admin")], "users:manage")).toBe(true);
  });

  it("denies roles not listed for the permission", () => {
    expect(can([global("viewer"), global("operator")], "users:manage")).toBe(false);
  });

  it("denies when the user has no roles", () => {
    expect(can([], "users:read")).toBe(false);
  });

  it("denies unknown permissions, including prototype keys", () => {
    for (const p of ["nope:nothing", "constructor", "__proto__", "toString"]) {
      expect(can([global("admin")], p as Permission)).toBe(false);
    }
  });

  it("applies environment-scoped grants only to that environment", () => {
    const roles = [scoped("admin", "env-a")];
    expect(can(roles, "users:manage", "env-a")).toBe(true);
    expect(can(roles, "users:manage", "env-b")).toBe(false);
    expect(can(roles, "users:manage")).toBe(false);
  });

  it("applies global grants to every environment", () => {
    expect(can([global("admin")], "users:manage", "env-a")).toBe(true);
  });
});

describe("requirePermission()", () => {
  it("returns 401 without a session", async () => {
    const res = await guardedApp(null, []).request("/users", { method: "POST" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: { code: "unauthorized", message: "Authentication required" },
    });
  });

  it("returns 403 for a signed-in user with no roles (deny by default)", async () => {
    const res = await guardedApp(alice, []).request("/users", { method: "POST" });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("forbidden");
  });

  it("returns 403 when no role grants the permission", async () => {
    const res = await guardedApp(alice, [global("viewer")]).request("/users", { method: "POST" });
    expect(res.status).toBe(403);
  });

  it("lets the request through when a role grants the permission", async () => {
    const res = await guardedApp(alice, [global("admin")]).request("/users", { method: "POST" });
    expect(res.status).toBe(200);
  });

  it("honours environment-scoped grants for the matching environment only", async () => {
    const app = guardedApp(alice, [scoped("admin", "env-a")]);
    expect((await app.request("/envs/env-a/users", { method: "POST" })).status).toBe(200);
    expect((await app.request("/envs/env-b/users", { method: "POST" })).status).toBe(403);
    // A scoped grant never satisfies a global route.
    expect((await app.request("/users", { method: "POST" })).status).toBe(403);
  });
});

describe("requireAuth()", () => {
  it("requires a session but no particular role", async () => {
    expect((await guardedApp(null, []).request("/me")).status).toBe(401);
    expect((await guardedApp(alice, []).request("/me")).status).toBe(200);
  });
});

describe("requirePermission() with real sessions", () => {
  it("enforces roles loaded from the database for signed-in users", async () => {
    const h = createHarness();
    await h.createUser("admin@example.com", [{ role: "admin" }]);
    await h.createUser("viewer@example.com", [{ role: "viewer" }]);
    const app = h.appWith((a) =>
      a.post("/api/things", requirePermission("users:manage"), (c) => c.json({ ok: true })),
    );

    const anonymous = await h.request(app, "/api/things", { json: {} });
    expect(anonymous.status).toBe(401);

    const viewer = await h.login("viewer@example.com", undefined, app);
    expect((await h.request(app, "/api/things", { json: {}, cookie: viewer.cookie })).status).toBe(403);

    const admin = await h.login("admin@example.com", undefined, app);
    expect((await h.request(app, "/api/things", { json: {}, cookie: admin.cookie })).status).toBe(200);
  });

  it("exposes the user's roles and permissions on GET /api/me", async () => {
    const h = createHarness();
    await h.createUser("admin@example.com", [{ role: "admin" }]);
    const { cookie } = await h.login("admin@example.com");

    const res = await h.request(h.app, "/api/me", { cookie });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.user.email).toBe("admin@example.com");
    expect(body.roles).toEqual([{ role: "admin", environmentId: null }]);
    expect(body.permissions).toContain("users:manage");

    expect((await h.request(h.app, "/api/me")).status).toBe(401);
  });
});

describe("deny by default: every route is guarded", () => {
  /** Routes that must stay reachable without a session. Keep this list short. */
  const PUBLIC = new Set([
    "GET /api/health",
    "GET /api/setup/status",
    "POST /api/setup",
    // One-time invite/reset links: the token is the credential (rate limited per IP).
    "POST /api/links/preview",
    "POST /api/links/accept",
    // Presence (one per tab): carries no data. Without a session it opens only to
    // close with session_revoked, because a refused upgrade (401) looks like an
    // outage to the browser and the tab would show "Reconnecting" forever.
    "GET /ws/presence",
    // Agents: the enrollment token, then a signed challenge, is the credential
    // (no session; rate limited per IP; failures audited through the limiter).
    "POST /api/agents/enroll",
    "GET /ws/agent",
    "GET /api/auth/*", // Better Auth: authenticates itself
    "POST /api/auth/*",
    "ALL /api/*", // 404 for unknown API paths (+ API-wide middleware)
    "ALL /ws/*", // 404 for unknown socket paths (+ socket-wide middleware)
    "ALL *", // UI proxy to Next; pages call the API, which enforces auth
    "ALL /*", // global middleware registered with app.use(fn), not a route
  ]);

  function unguardedRoutes(app: Hono<AppEnv>): string[] {
    const byRoute = new Map<string, unknown[]>();
    for (const r of app.routes) {
      const key = `${r.method} ${r.path}`;
      byRoute.set(key, [...(byRoute.get(key) ?? []), r.handler]);
    }
    // `ALL` entries for "*"/"/api/*" also include app.use() middleware: those
    // apply to every route and are covered by the PUBLIC list above.
    return [...byRoute.entries()]
      .filter(([key, handlers]) => !PUBLIC.has(key) && !handlers.some(isGuard))
      .map(([key]) => key);
  }

  it("has a guard or an explicit public exemption on every API route", () => {
    expect(unguardedRoutes(createHarness().app)).toEqual([]);
  });

  it("catches a route registered without a guard", () => {
    const app = createHarness().appWith((a) => {
      a.post("/api/oops", (c) => c.json({}));
      a.post("/api/fine", requirePermission("users:manage"), (c) => c.json({}));
    });
    expect(unguardedRoutes(app)).toEqual(["POST /api/oops"]);
  });
});
