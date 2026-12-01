import { schema } from "@bulkhead/db";
import { describe, expect, it } from "vitest";
import { createHarness, PASSWORD } from "../../test/harness.ts";
import { ResetPasswordError, resetPassword } from "./reset-password.ts";

const NEW_PASSWORD = "a-brand-new-password-42";

describe("resetPassword()", () => {
  it("sets the new password, revokes every session and audits with actor cli", async () => {
    const h = createHarness();
    const user = await h.createUser("ada@example.com", [{ role: "admin" }]);
    const first = await h.login("ada@example.com");
    await h.login("ada@example.com");
    expect(h.db.select().from(schema.sessions).all()).toHaveLength(2);

    const result = await resetPassword(
      { db: h.db, auth: h.auth },
      { email: "ADA@example.com", password: NEW_PASSWORD, actor: "cli", osUser: "ops" },
    );
    expect(result).toEqual({ userId: user.id, sessionsRevoked: 2 });

    // Old session is dead, old password fails, new password works.
    expect((await h.request(h.app, "/api/me", { cookie: first.cookie })).status).toBe(401);
    expect((await h.login("ada@example.com", PASSWORD)).res.status).toBe(401);
    expect((await h.login("ada@example.com", NEW_PASSWORD)).res.status).toBe(200);

    const row = h.auditRows().find((r) => r.action === "user.reset_password");
    expect(row).toMatchObject({
      userId: null,
      targetType: "user",
      targetRef: user.id,
      metadata: { actor: "cli", osUser: "ops", outcome: "success", sessionsRevoked: 2 },
    });
    expect(JSON.stringify(row)).not.toContain(NEW_PASSWORD);
  });

  it("enforces the password policy", async () => {
    const h = createHarness();
    await h.createUser("ada@example.com");
    await expect(
      resetPassword({ db: h.db, auth: h.auth }, { email: "ada@example.com", password: "short", actor: "cli" }),
    ).rejects.toThrow(ResetPasswordError);
  });

  it("rejects unknown users and records the attempt", async () => {
    const h = createHarness();
    await expect(
      resetPassword(
        { db: h.db, auth: h.auth },
        { email: "ghost@example.com", password: NEW_PASSWORD, actor: "cli" },
      ),
    ).rejects.toThrow(/No user/);
    expect(h.auditRows().at(-1)).toMatchObject({
      action: "user.reset_password",
      metadata: { outcome: "failure", reason: "unknown_user" },
    });
  });
});
