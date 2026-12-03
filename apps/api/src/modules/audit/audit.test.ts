import { createDb, IN_MEMORY, runMigrations, schema } from "@bulkhead/db";
import { describe, expect, it } from "vitest";
import { requirePermission } from "../../lib/rbac.ts";
import { createHarness, type Harness, PASSWORD, TEST_IP } from "../../test/harness.ts";
import { auditAction } from "./middleware.ts";
import { annotateAudit, writeAudit } from "./service.ts";

const SETUP = { name: "Ada", email: "ada@example.com", password: PASSWORD };

/** Run first-run setup through the API; returns the created admin's id. */
async function runSetup(h: Harness) {
  const token = h.setup.start();
  const res = await h.request(h.app, "/api/setup", { json: { ...SETUP, token } });
  expect(res.status).toBe(201);
  return { token, userId: (await res.json()).user.id as string };
}

describe("audit middleware: what gets recorded", () => {
  it("records the setup admin creation", async () => {
    const h = createHarness();
    const { token, userId } = await runSetup(h);

    const [row] = h.auditRows();
    expect(row).toMatchObject({
      action: "setup.create_admin",
      userId,
      targetType: "user",
      targetRef: userId,
      ip: TEST_IP,
      metadata: {
        email: "ada@example.com",
        role: "admin",
        method: "POST",
        path: "/api/setup",
        status: 201,
        outcome: "success",
      },
    });
    // Neither the password nor the setup token may reach the log.
    const serialized = JSON.stringify(h.auditRows());
    expect(serialized).not.toContain(PASSWORD);
    expect(serialized).not.toContain(token);
  });

  it("records a successful login with the signed-in user", async () => {
    const h = createHarness();
    const { userId } = await runSetup(h);

    const { res } = await h.login("ada@example.com");
    expect(res.status).toBe(200);

    expect(h.auditRows().at(-1)).toMatchObject({
      action: "auth.login",
      userId,
      targetType: "user",
      targetRef: userId,
      ip: TEST_IP,
      metadata: { email: "ada@example.com", status: 200, outcome: "success" },
    });
  });

  it("records a failed login without the password", async () => {
    const h = createHarness();
    await runSetup(h);

    const { res } = await h.login("ada@example.com", "wrong-password-123");
    expect(res.status).toBe(401);

    const row = h.auditRows().at(-1);
    expect(row).toMatchObject({
      action: "auth.login",
      userId: null,
      metadata: { email: "ada@example.com", status: 401, outcome: "failure" },
    });
    expect(row?.metadata.reason).toBeTypeOf("string");
    expect(JSON.stringify(row)).not.toContain("wrong-password-123");
  });

  it("records logout with the user who signed out", async () => {
    const h = createHarness();
    const { userId } = await runSetup(h);
    const { cookie } = await h.login("ada@example.com");

    const res = await h.request(h.app, "/api/auth/sign-out", { json: {}, cookie });
    expect(res.status).toBe(200);

    expect(h.auditRows().at(-1)).toMatchObject({
      action: "auth.logout",
      userId,
      metadata: { status: 200, outcome: "success" },
    });
  });

  it("does not record reads", async () => {
    const h = createHarness();
    await runSetup(h);
    const before = h.auditRows().length;
    await h.request(h.app, "/api/health");
    await h.request(h.app, "/api/setup/status");
    await h.request(h.app, "/api/me");
    expect(h.auditRows()).toHaveLength(before);
  });

  it("records requests refused by a permission check, and never stores the body", async () => {
    const h = createHarness();
    const viewer = await h.createUser("viewer@example.com", [{ role: "viewer" }]);
    const app = h.appWith((a) =>
      a.post("/api/users", auditAction("users.create"), requirePermission("users:manage"), (c) =>
        c.json({ ok: true }),
      ),
    );
    const { cookie } = await h.login("viewer@example.com", undefined, app);

    const body = { email: "new@example.com", password: "a-secret-password-value" };
    // Authenticated denials are never rate-limited: both are recorded.
    for (let i = 0; i < 2; i++) {
      const res = await h.request(app, "/api/users", { json: body, cookie });
      expect(res.status).toBe(403);
    }

    const denials = h.auditRows().filter((r) => r.action === "users.create");
    expect(denials).toHaveLength(2);
    expect(denials[0]).toMatchObject({
      userId: viewer.id,
      metadata: { status: 403, outcome: "failure" },
    });
    expect(JSON.stringify(denials)).not.toContain("a-secret-password-value");
  });

  it("uses the route pattern as the default action and records the environment", async () => {
    const h = createHarness();
    await h.createUser("admin@example.com", [{ role: "admin" }]);
    const app = h.appWith((a) =>
      a.post("/api/envs/:envId/users", requirePermission("users:manage", { envParam: "envId" }), (c) => {
        // Handlers cannot overwrite the system fields.
        annotateAudit(c, { metadata: { status: 999, outcome: "forged", note: "kept" } });
        return c.json({ ok: true });
      }),
    );
    const { cookie } = await h.login("admin@example.com", undefined, app);

    await h.request(app, "/api/envs/env-a/users", { json: {}, cookie });

    expect(h.auditRows().at(-1)).toMatchObject({
      action: "POST /api/envs/:envId/users",
      envId: "env-a",
      metadata: { status: 200, outcome: "success", note: "kept", path: "/api/envs/env-a/users" },
    });
  });
});

describe("audit middleware: flood protection for unauthenticated failures", () => {
  it("writes at most one row per IP per minute and reports what it dropped", async () => {
    const h = createHarness();
    await runSetup(h);
    const failedLogin = (ip: string) =>
      h.request(h.app, "/api/auth/sign-in/email", {
        json: { email: "ada@example.com", password: "nope-nope-nope" },
        ip,
      });

    const before = h.auditRows().length;
    for (let i = 0; i < 3; i++) expect((await failedLogin("198.51.100.7")).status).toBe(401);
    expect(h.auditRows()).toHaveLength(before + 1);

    // Another source gets its own row.
    await failedLogin("198.51.100.8");
    expect(h.auditRows()).toHaveLength(before + 2);

    // After the window, the next row reports the two dropped events.
    h.clock.now += 61_000;
    await failedLogin("198.51.100.7");
    expect(h.auditRows().at(-1)?.metadata).toMatchObject({
      outcome: "failure",
      suppressedSinceLastRow: 2,
    });
  });

  it("caps 401s from protected routes and unknown API paths too", async () => {
    const h = createHarness();
    const before = h.auditRows().length;
    const a = await h.request(h.app, "/api/auth/two-factor/enable", { json: { password: "x" } });
    const b = await h.request(h.app, "/api/does-not-exist", { json: {} });
    expect(a.status).toBe(401);
    expect(b.status).toBe(404);
    expect(h.auditRows()).toHaveLength(before + 1);
  });

  it("never caps successful anonymous actions", async () => {
    const h = createHarness();
    await h.request(h.app, "/api/does-not-exist", { json: {} }); // uses this IP's window
    await runSetup(h); // same IP, success: still recorded
    expect(h.auditRows().map((r) => r.action)).toContain("setup.create_admin");
  });
});

describe("audit_log is append-only", () => {
  it("rejects UPDATE and DELETE at the database level", () => {
    const db = createDb(IN_MEMORY);
    runMigrations(db);
    writeAudit(db, {
      action: "test",
      userId: null,
      targetType: null,
      targetRef: null,
      envId: null,
      ip: null,
      metadata: {},
    });

    expect(() => db.update(schema.auditLog).set({ action: "rewritten" }).run()).toThrow(
      /append-only/,
    );
    expect(() => db.delete(schema.auditLog).run()).toThrow(/append-only/);
    // Raw driver, bypassing Drizzle and the API entirely.
    expect(() => db.$client.prepare("DELETE FROM audit_log").run()).toThrow(/append-only/);
    expect(() => db.$client.prepare("UPDATE audit_log SET ip = '0.0.0.0'").run()).toThrow(
      /append-only/,
    );
    expect(db.select().from(schema.auditLog).all()).toHaveLength(1);
  });

  it("exposes no route that could change or delete audit rows", () => {
    const mutating = createHarness()
      .app.routes.filter((r) => ["PUT", "PATCH", "DELETE"].includes(r.method))
      .filter((r) => /audit/i.test(r.path));
    expect(mutating).toEqual([]);
  });
});
