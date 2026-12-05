import { schema } from "@rampart/db";
import { describe, expect, it } from "vitest";
import { createHarness, PASSWORD } from "../../test/harness.ts";

const ADMIN = { name: "Ada", email: "Ada@Example.com", password: PASSWORD };

describe("first-run setup", () => {
  it("is open only until the first admin exists", async () => {
    const h = createHarness();
    const token = h.setup.start();
    expect(token).toBeTruthy();

    const status = async () => (await (await h.request(h.app, "/api/setup/status")).json()).needsSetup;
    expect(await status()).toBe(true);

    const res = await h.request(h.app, "/api/setup", { json: { ...ADMIN, token } });
    expect(res.status).toBe(201);
    const { user } = await res.json();
    expect(user.email).toBe("ada@example.com"); // normalised

    expect(await status()).toBe(false);
    // The old token is dead, and setup stays closed.
    const again = await h.request(h.app, "/api/setup", { json: { ...ADMIN, token } });
    expect(again.status).toBe(409);
    expect(h.setup.start()).toBeNull();
  });

  it("creates an admin who can sign in", async () => {
    const h = createHarness();
    const token = h.setup.start();
    await h.request(h.app, "/api/setup", { json: { ...ADMIN, token } });

    const { res, cookie } = await h.login("ada@example.com");
    expect(res.status).toBe(200);
    const me = await (await h.request(h.app, "/api/me", { cookie })).json();
    expect(me.roles).toEqual([{ role: "admin", environmentId: null }]);
    expect(me.dockerAccess).toBe("proxy");
  });

  it("tells the UI when Rampart runs in quick-try mode (socket mounted, no proxy)", async () => {
    const h = createHarness({ dockerAccess: "direct-socket" });
    await h.createUser("viewer@example.com", [{ role: "viewer" }]);
    const { cookie } = await h.login("viewer@example.com");
    expect((await (await h.request(h.app, "/api/me", { cookie })).json()).dockerAccess).toBe("direct-socket");
  });

  it("requires the setup token from the logs", async () => {
    const h = createHarness();
    h.setup.start();

    const wrong = await h.request(h.app, "/api/setup", { json: { ...ADMIN, token: "guess" } });
    expect(wrong.status).toBe(403);

    const missing = await h.request(h.app, "/api/setup", { json: ADMIN });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error.code).toBe("validation_failed");

    expect(h.db.select().from(schema.users).all()).toHaveLength(0);
  });

  it("enforces the password policy without echoing input", async () => {
    const h = createHarness();
    const token = h.setup.start();
    const res = await h.request(h.app, "/api/setup", {
      json: { ...ADMIN, token, password: "short-pw" },
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain("password");
    expect(text).not.toContain("short-pw");
  });

  it("lets exactly one of two concurrent setups win", async () => {
    const h = createHarness();
    const token = h.setup.start();
    const results = await Promise.all([
      h.request(h.app, "/api/setup", { json: { ...ADMIN, token } }),
      h.request(h.app, "/api/setup", {
        json: { ...ADMIN, email: "eve@example.com", token },
      }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(h.db.select().from(schema.users).all()).toHaveLength(1);
    expect(h.db.select().from(schema.userRoles).all()).toHaveLength(1);
  });
});

describe("Better Auth hardening", () => {
  it("has public sign-up disabled", async () => {
    const h = createHarness();
    const res = await h.request(h.app, "/api/auth/sign-up/email", {
      json: { name: "Mallory", email: "m@example.com", password: PASSWORD },
    });
    expect(res.status).toBe(404);
    expect(h.db.select().from(schema.users).all()).toHaveLength(0);
  });

  it("rate-limits sign-in per client IP, ignoring a client-sent IP header", async () => {
    const h = createHarness({ rateLimit: true });
    await h.createUser("ada@example.com", [{ role: "admin" }]);
    const attempt = (ip: string, spoof?: string) =>
      h.request(h.app, "/api/auth/sign-in/email", {
        json: { email: "ada@example.com", password: "wrong-password-xyz" },
        ip,
        ...(spoof ? { headers: { "x-rampart-client-ip": spoof } } : {}),
      });

    for (let i = 0; i < 5; i++) {
      expect((await attempt("192.0.2.50", `10.0.0.${i}`)).status).toBe(401);
    }
    // Rotating the spoofed header does not help: the limit is on the real IP.
    expect((await attempt("192.0.2.50", "10.0.0.99")).status).toBe(429);
    // Another client is unaffected.
    expect((await attempt("192.0.2.51")).status).toBe(401);
  });
});
