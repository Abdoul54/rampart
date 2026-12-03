import { describe, expect, it } from "vitest";
import { createHarness, PASSWORD } from "../../test/harness.ts";

const NEW_PASSWORD = "a-brand-new-passphrase-42";
const json = async (res: Response) => (await res.json()) as Record<string, any>;

async function setup(opts: Parameters<typeof createHarness>[0] = {}) {
  const h = createHarness(opts);
  await h.createUser("op@example.com", [{ role: "operator" }]);
  const here = (await h.login("op@example.com")).cookie;
  const elsewhere = (await h.login("op@example.com")).cookie;
  const api = (cookie: string, path: string, init: { method?: string; json?: unknown } = {}) => h.request(h.app, `/api${path}`, { cookie, ...init });
  return { h, here, elsewhere, api };
}

describe("/settings/account (self-service)", () => {
  it("lists own sessions with the current one marked; revokes one or all others", async () => {
    const { h, here, elsewhere, api } = await setup();
    const third = (await h.login("op@example.com")).cookie;
    const sessions = (await json(await api(here, "/me/sessions"))).sessions as { id: string; current: boolean }[];
    expect(sessions).toHaveLength(3);
    expect(sessions.filter((s) => s.current)).toHaveLength(1);
    const other = sessions.find((s) => !s.current);
    expect((await api(here, `/me/sessions/${other?.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await json(await api(here, "/me/sessions", { method: "DELETE" }))).toEqual({ revoked: 1 });
    expect((await api(here, "/me")).status).toBe(200);
    expect((await api(elsewhere, "/me")).status).toBe(401);
    expect((await api(third, "/me")).status).toBe(401);
    // Someone else's session id: not found, nothing revoked.
    await h.createUser("x@example.com");
    const x = (await h.login("x@example.com")).cookie;
    const xSession = (await json(await api(x, "/me/sessions"))).sessions[0].id;
    expect((await api(here, `/me/sessions/${xSession}`, { method: "DELETE" })).status).toBe(404);
    expect((await api(x, "/me")).status).toBe(200);
    expect(h.auditRows().filter((r) => r.action.startsWith("account.session")).map((r) => [r.action, r.outcome])).toEqual([
      ["account.session_revoke", "success"],
      ["account.sessions_revoke", "success"],
      ["account.session_revoke", "error"],
    ]);
  });

  it("change password: needs the current one, min 12, signs out other sessions only", async () => {
    const { h, here, elsewhere, api } = await setup();
    const wrong = await api(here, "/me/password", { json: { currentPassword: "nope-nope-nope", newPassword: NEW_PASSWORD } });
    expect(wrong.status).toBe(400);
    expect((await api(here, "/me/password", { json: { currentPassword: PASSWORD, newPassword: "short" } })).status).toBe(400);
    expect((await api(elsewhere, "/me")).status).toBe(200);

    const ok = await api(here, "/me/password", { json: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD } });
    expect(await json(ok)).toEqual({ otherSessionsRevoked: 1 });
    expect((await api(here, "/me")).status).toBe(200);
    expect((await api(elsewhere, "/me")).status).toBe(401);
    expect((await h.login("op@example.com")).res.status).toBe(401);
    expect((await h.login("op@example.com", NEW_PASSWORD)).res.status).toBe(200);

    const rows = h.auditRows().filter((r) => r.action === "account.password_change");
    expect(rows.map((r) => [r.outcome, r.metadata?.reason ?? null])).toEqual([
      ["error", "wrong_current_password"],
      ["error", null],
      ["success", null],
    ]);
    expect(JSON.stringify(rows)).not.toContain(NEW_PASSWORD);
    // Better Auth's own endpoints for this are switched off (unaudited).
    expect((await api(here, "/auth/change-password", { json: { currentPassword: NEW_PASSWORD, newPassword: "x".repeat(20) } })).status).toBe(404);
    expect((await api(here, "/auth/revoke-sessions", { json: {} })).status).toBe(404);
  });

  it("password changes are rate limited", async () => {
    const { here, api } = await setup({ passwordLimit: { max: 2, windowMs: 60_000 } });
    const attempt = () => api(here, "/me/password", { json: { currentPassword: "nope-nope-nope", newPassword: NEW_PASSWORD } });
    expect((await attempt()).status).toBe(400);
    expect((await attempt()).status).toBe(400);
    expect((await attempt()).status).toBe(429);
  });
});
