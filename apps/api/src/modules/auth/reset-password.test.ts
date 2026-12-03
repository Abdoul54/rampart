import { eq, schema } from "@bulkhead/db";
import { describe, expect, it } from "vitest";
import { createHarness, PASSWORD } from "../../test/harness.ts";
import { mergeCookies, totp } from "../../test/totp.ts";
import { parseResetArgs, ResetPasswordError, resetPassword } from "./reset-password.ts";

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
    expect(result).toEqual({ userId: user.id, sessionsRevoked: 2, passwordReset: true, twoFactorReset: false });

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

  it("--reset-2fa removes 2FA (with or without a new password), signs out, audits each part", async () => {
    const h = createHarness();
    const user = await h.createUser("ada@example.com", [{ role: "admin" }]);
    let cookie = (await h.login("ada@example.com")).cookie;
    const enable = await h.request(h.app, "/api/auth/two-factor/enable", { json: { password: PASSWORD }, cookie });
    const { totpURI } = (await enable.json()) as { totpURI: string };
    const verified = await h.request(h.app, "/api/auth/two-factor/verify-totp", { json: { code: totp(totpURI) }, cookie });
    cookie = mergeCookies(cookie, verified);
    expect(h.db.select().from(schema.users).where(eq(schema.users.id, user.id)).get()?.twoFactorEnabled).toBe(true);

    // --reset-2fa --keep-password: 2FA only.
    const result = await resetPassword({ db: h.db, auth: h.auth }, { email: "ada@example.com", password: null, resetTwoFactor: true, actor: "cli", osUser: "ops" });
    expect(result).toEqual({ userId: user.id, sessionsRevoked: 1, passwordReset: false, twoFactorReset: true });
    expect(h.db.select().from(schema.twoFactors).all()).toEqual([]);
    expect(h.db.select().from(schema.users).where(eq(schema.users.id, user.id)).get()?.twoFactorEnabled).toBe(false);
    expect((await h.request(h.app, "/api/me", { cookie })).status).toBe(401);
    // The old password still works, without a code.
    const login = await h.login("ada@example.com");
    expect(login.res.status).toBe(200);
    expect(await login.res.json()).not.toHaveProperty("twoFactorRedirect");
    expect(h.auditRows().filter((r) => r.action.startsWith("user.reset")).map((r) => [r.action, r.metadata?.outcome, r.metadata?.wasEnabled])).toEqual([
      ["user.reset_2fa", "success", true],
    ]);

    // --reset-2fa with a password: both, two audit rows.
    const both = await resetPassword({ db: h.db, auth: h.auth }, { email: "ada@example.com", password: NEW_PASSWORD, resetTwoFactor: true, actor: "cli" });
    expect(both).toMatchObject({ passwordReset: true, twoFactorReset: true, sessionsRevoked: 1 });
    expect(h.auditRows().filter((r) => r.action.startsWith("user.reset")).map((r) => r.action)).toEqual(["user.reset_2fa", "user.reset_2fa", "user.reset_password"]);
  });

  it("parses the CLI flags", () => {
    expect(parseResetArgs(["ada@example.com"])).toEqual({ email: "ada@example.com", resetTwoFactor: false, keepPassword: false });
    expect(parseResetArgs(["--reset-2fa", "ada@example.com"])).toEqual({ email: "ada@example.com", resetTwoFactor: true, keepPassword: false });
    expect(parseResetArgs(["ada@example.com", "--reset-2fa", "--keep-password"])).toEqual({ email: "ada@example.com", resetTwoFactor: true, keepPassword: true });
    expect(parseResetArgs(["ada@example.com", "--keep-password"])).toBeNull(); // nothing to do
    expect(parseResetArgs(["ada@example.com", "--force"])).toBeNull();
    expect(parseResetArgs([])).toBeNull();
    expect(parseResetArgs(["a@example.com", "b@example.com"])).toBeNull();
  });
});
