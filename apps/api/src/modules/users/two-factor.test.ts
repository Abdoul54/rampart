import { eq, schema } from "@rampart/db";
import { TWO_FACTOR_GRACE_MS, WS_CLOSE } from "@rampart/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, FakeEngine, onlineDocker, PASSWORD } from "../../test/harness.ts";
import { mergeCookies, totp, totpSecret } from "../../test/totp.ts";

const json = async (res: Response) => (await res.json()) as Record<string, any>;
const SOCK = "unix:///var/run/a.sock";
const HOUR = 60 * 60 * 1000;

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (stops.length) await stops.pop()?.();
});

async function setup(opts: Parameters<typeof createHarness>[0] = {}) {
  const h = createHarness(opts);
  const engine = new FakeEngine();
  const web = engine.add({ name: "web", image: "shop:1" });
  h.docker.set(SOCK, onlineDocker({}, engine));
  const env = h.environments.create({ name: "alpha", endpoint: SOCK });
  const admin = await h.createUser("admin@example.com", [{ role: "admin" }]);
  const viewer = await h.createUser("viewer@example.com", [{ role: "viewer" }]);
  const auth = (cookie: string, path: string, body: unknown, ip?: string) =>
    h.request(h.app, `/api/auth${path}`, { json: body, cookie, ...(ip ? { ip } : {}) });
  const api = (cookie: string, path: string, init: { method?: string; json?: unknown } = {}) => h.request(h.app, `/api${path}`, { cookie, ...init });

  /** Enrol: password → URI + backup codes → confirm with a code. */
  async function enrol(cookie: string) {
    const started = await auth(cookie, "/two-factor/enable", { password: PASSWORD });
    expect(started.status).toBe(200);
    const { totpURI, backupCodes } = await json(started);
    const confirmed = await auth(cookie, "/two-factor/verify-totp", { code: totp(totpURI) });
    expect(confirmed.status).toBe(200);
    return { totpURI: totpURI as string, backupCodes: backupCodes as string[], cookie: mergeCookies(cookie, confirmed) };
  }

  /** Password step of a sign-in; returns the pending-2FA cookie. */
  async function passwordStep(email: string, ip?: string) {
    const res = await h.request(h.app, "/api/auth/sign-in/email", { json: { email, password: PASSWORD }, ...(ip ? { ip } : {}) });
    return { res, body: await json(res), cookie: mergeCookies("", res) };
  }

  return { h, env, web, admin, viewer, auth, api, enrol, passwordStep };
}

describe("enrolment", () => {
  it("QR URI + manual key, confirmed with a code; 10 backup codes stored as hashes only", async () => {
    const { h, admin, auth, api } = await setup();
    const { cookie } = await h.login("admin@example.com");
    const started = await json(await auth(cookie, "/two-factor/enable", { password: PASSWORD }));
    expect(started.totpURI).toMatch(/^otpauth:\/\/totp\/Rampart:admin%40example\.com\?/);
    expect(new URL(started.totpURI).searchParams.get("issuer")).toBe("Rampart");
    expect(totpSecret(started.totpURI)).toMatch(/^[A-Z2-7]{32,}$/);
    expect(started.backupCodes).toHaveLength(10);

    const row = h.db.select().from(schema.twoFactors).where(eq(schema.twoFactors.userId, admin.id)).get();
    const stored = JSON.parse(row?.backupCodes ?? "[]") as string[];
    expect(stored).toHaveLength(10);
    expect(stored.every((c) => c.startsWith("hmac1:"))).toBe(true);
    for (const code of started.backupCodes) expect(row?.backupCodes).not.toContain(code);
    expect(row?.secret).not.toContain(totpSecret(started.totpURI)); // encrypted at rest

    // Not enabled until a code confirms it.
    expect((await json(await api(cookie, "/me"))).twoFactor.enabled).toBe(false);
    expect((await auth(cookie, "/two-factor/verify-totp", { code: "000000" })).status).toBe(401);
    const ok = await auth(cookie, "/two-factor/verify-totp", { code: totp(started.totpURI) });
    expect(ok.status).toBe(200);
    expect((await json(await api(mergeCookies(cookie, ok), "/me"))).twoFactor.enabled).toBe(true);

    const rows = h.auditRows().filter((r) => r.action.startsWith("account.2fa"));
    expect(rows.map((r) => [r.action, r.outcome])).toEqual([
      ["account.2fa_setup", "success"],
      ["account.2fa_enrol", "denied"],
      ["account.2fa_enrol", "success"],
    ]);
    expect(rows.every((r) => r.userId === admin.id)).toBe(true);
    // No code, secret or URI in the audit log.
    expect(JSON.stringify(h.auditRows())).not.toContain(totpSecret(started.totpURI));
  });

  it("TOTP only: no email/SMS codes, no custom issuer", async () => {
    const { h, auth } = await setup();
    const { cookie } = await h.login("admin@example.com");
    expect((await auth(cookie, "/two-factor/enable", { password: PASSWORD, method: "otp" })).status).toBe(400);
    expect((await auth(cookie, "/two-factor/enable", { password: PASSWORD, issuer: "Evil Corp" })).status).toBe(400);
    expect((await auth(cookie, "/two-factor/send-otp", {})).status).toBe(404);
    expect((await auth(cookie, "/two-factor/get-totp-uri", { password: PASSWORD })).status).toBe(404);
  });
});

describe("sign-in with 2FA", () => {
  it("password, then a TOTP code; no session before the code; no trusted devices", async () => {
    const { h, enrol, passwordStep, auth, api, admin } = await setup();
    const { totpURI } = await enrol((await h.login("admin@example.com")).cookie);

    const step = await passwordStep("admin@example.com");
    expect(step.body).toMatchObject({ twoFactorRedirect: true });
    expect((await api(step.cookie, "/me")).status).toBe(401);

    const verified = await auth(step.cookie, "/two-factor/verify-totp", { code: totp(totpURI), trustDevice: true });
    expect(verified.status).toBe(200);
    expect(verified.headers.getSetCookie().join()).not.toMatch(/trust_device=[^;]/);
    const cookie = mergeCookies(step.cookie, verified);
    expect((await json(await api(cookie, "/me"))).user.id).toBe(admin.id);

    // A new sign-in still asks for a code (the device wasn't trusted).
    expect((await passwordStep("admin@example.com")).body).toMatchObject({ twoFactorRedirect: true });
    const login = h.auditRows().filter((r) => r.action === "auth.login").at(-1);
    expect(login?.metadata).toMatchObject({ twoFactor: "pending" });
    expect(h.auditRows().filter((r) => r.action === "auth.2fa_verify").map((r) => [r.outcome, r.userId, r.metadata?.factor])).toEqual([["success", admin.id, "totp"]]);
  });

  it("backup codes work once each", async () => {
    const { h, enrol, passwordStep, auth, api, admin } = await setup();
    const { backupCodes } = await enrol((await h.login("admin@example.com")).cookie);
    const code = backupCodes[0] ?? "";

    const first = await passwordStep("admin@example.com");
    const used = await auth(first.cookie, "/two-factor/verify-backup-code", { code });
    expect(used.status).toBe(200);
    expect((await api(mergeCookies(first.cookie, used), "/me")).status).toBe(200);
    const left = JSON.parse(h.db.select().from(schema.twoFactors).where(eq(schema.twoFactors.userId, admin.id)).get()?.backupCodes ?? "[]");
    expect(left).toHaveLength(9);
    expect(left.every((c: string) => c.startsWith("hmac1:"))).toBe(true);

    const second = await passwordStep("admin@example.com");
    expect((await auth(second.cookie, "/two-factor/verify-backup-code", { code })).status).toBe(401);
    // A stored hash isn't a code either.
    expect((await auth(second.cookie, "/two-factor/verify-backup-code", { code: left[0] })).status).toBe(401);
    expect((await auth(second.cookie, "/two-factor/verify-backup-code", { code: backupCodes[1] })).status).toBe(200);
  });

  it("locks 2FA for the account after 5 wrong codes, even with the right one", async () => {
    const { h, enrol, passwordStep, auth } = await setup();
    const { totpURI } = await enrol((await h.login("admin@example.com")).cookie);
    const step = await passwordStep("admin@example.com");
    for (let i = 0; i < 5; i++) expect((await auth(step.cookie, "/two-factor/verify-totp", { code: "000000" })).status).toBe(401);
    const locked = await auth(step.cookie, "/two-factor/verify-totp", { code: totp(totpURI) });
    expect(locked.status).toBe(429);
    // A fresh password step doesn't reset the lock.
    const again = await passwordStep("admin@example.com");
    expect((await auth(again.cookie, "/two-factor/verify-totp", { code: totp(totpURI) })).status).toBe(429);
  });

  it("rate-limits code attempts per IP", async () => {
    const { h, enrol, passwordStep, auth } = await setup({ rateLimit: true });
    await enrol((await h.login("admin@example.com", PASSWORD)).cookie);
    const ip = "198.51.100.33";
    const step = await passwordStep("admin@example.com", ip);
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push((await auth(step.cookie, "/two-factor/verify-backup-code", { code: `nope-${i}` }, ip)).status);
    expect(statuses.slice(0, 5).every((s) => s === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("require 2FA for admins", () => {
  it("grace period from first sight, then only enrolment is allowed; HTTP and sockets", async () => {
    const { h, env, web, api, auth, enrol } = await setup({ require2fa: "admins" });
    const server = await h.listen();
    stops.push(server.close);
    let cookie = (await h.login("admin@example.com")).cookie;
    const viewerCookie = (await h.login("viewer@example.com")).cookie;

    const me = await json(await api(cookie, "/me"));
    expect(me.twoFactor).toEqual({ enabled: false, required: true, enrolBy: new Date(h.clock.now + TWO_FACTOR_GRACE_MS).toISOString(), blocked: false });
    expect((await json(await api(viewerCookie, "/me"))).twoFactor).toMatchObject({ required: false, enrolBy: null });
    expect((await api(cookie, "/users")).status).toBe(200);
    const socket = await h.openSocket(`${server.ws}/ws/environments/${env.id}/containers/${web}/logs`, { cookie });
    expect(socket.status).toBe(101);

    // Grace over: blocked everywhere except what enrolling needs.
    h.clock.now += TWO_FACTOR_GRACE_MS + 1;
    const blocked = await api(cookie, "/users");
    expect(blocked.status).toBe(403);
    expect((await json(blocked)).error.code).toBe("two_factor_required");
    expect((await api(cookie, `/environments/${env.id}/containers`)).status).toBe(403);
    expect((await json(await api(cookie, "/me"))).twoFactor.blocked).toBe(true);
    expect((await api(cookie, "/me/sessions")).status).toBe(200);
    // (Keep the session itself valid, so only the 2FA block closes the socket. Valid on both
    // clocks: the socket registry reads the test clock, Better Auth's session lookup the real
    // one. The test clock is fixed in the past, so `clock.now + HOUR` alone expired for real
    // on 2026-12-04 13:00 UTC and the upgrade got 401.)
    h.db.update(schema.sessions).set({ expiresAt: new Date(Math.max(h.clock.now, Date.now()) + HOUR) }).run();
    h.sockets.revalidate();
    if (!("closed" in socket)) throw new Error("socket did not open");
    expect((await socket.closed).code).toBe(WS_CLOSE.permissionRevoked);
    expect((await h.openSocket(`${server.ws}/ws/environments/${env.id}/containers/${web}/logs`, { cookie })).status).toBe(403);
    // Viewers aren't affected.
    expect((await api(viewerCookie, `/environments/${env.id}/containers`)).status).toBe(200);

    // Enrolling unblocks, and 2FA can't then be turned off.
    cookie = (await enrol(cookie)).cookie;
    expect((await api(cookie, "/users")).status).toBe(200);
    const disable = await auth(cookie, "/two-factor/disable", { password: PASSWORD });
    expect(disable.status).toBe(403);
    expect(h.auditRows().filter((r) => r.action === "account.2fa_disable").map((r) => r.outcome)).toEqual(["denied"]);
  });

  it("applies to scoped admins; existing admins start a grace period at their next request", async () => {
    const { h, env, api } = await setup({ require2fa: "admins" });
    const scoped = await h.createUser("scoped@example.com", [{ role: "admin", environmentId: env.id }]);
    const cookie = (await h.login("scoped@example.com")).cookie;
    expect(h.db.select().from(schema.users).where(eq(schema.users.id, scoped.id)).get()?.twoFactorGraceUntil).toBeNull();
    expect((await json(await api(cookie, "/me"))).twoFactor.required).toBe(true);
    expect(h.db.select().from(schema.users).where(eq(schema.users.id, scoped.id)).get()?.twoFactorGraceUntil).toBeTruthy();
    h.clock.now += 10 * HOUR;
    // The grace period started at the first request, not now.
    expect((await json(await api(cookie, "/me"))).twoFactor.enrolBy).toBe(new Date(h.clock.now - 10 * HOUR + TWO_FACTOR_GRACE_MS).toISOString());
  });

  it("optional for everyone else: a viewer can enrol and turn it off again", async () => {
    const { h, enrol, auth, api } = await setup({ require2fa: "admins" });
    const { cookie } = await enrol((await h.login("viewer@example.com")).cookie);
    const off = await auth(cookie, "/two-factor/disable", { password: PASSWORD });
    expect(off.status).toBe(200);
    expect((await json(await api(mergeCookies(cookie, off), "/me"))).twoFactor.enabled).toBe(false);
  });

  it("losing admin restores access without 2FA; regaining it starts a fresh grace period", async () => {
    const { h, admin, api } = await setup({ require2fa: "admins" });
    await h.createUser("other@example.com", [{ role: "admin" }]);
    const cookie = (await h.login("admin@example.com")).cookie;
    await api(cookie, "/me");
    h.clock.now += TWO_FACTOR_GRACE_MS + 1;
    expect((await api(cookie, "/environments")).status).toBe(403);
    h.db.update(schema.userRoles).set({ roleId: "viewer" }).where(eq(schema.userRoles.userId, admin.id)).run();
    expect((await api(cookie, "/environments")).status).toBe(200);
    h.db.update(schema.userRoles).set({ roleId: "admin" }).where(eq(schema.userRoles.userId, admin.id)).run();
    expect((await json(await api(cookie, "/me"))).twoFactor).toMatchObject({ blocked: false, enrolBy: new Date(h.clock.now + TWO_FACTOR_GRACE_MS).toISOString() });
  });
});

describe("2FA not required (the default)", () => {
  it("a new install asks nobody to enrol: no requirement, no grace period, nothing blocked", async () => {
    const { h, api, admin } = await setup();
    const cookie = (await h.login("admin@example.com")).cookie;
    expect((await json(await api(cookie, "/me"))).twoFactor).toEqual({ enabled: false, required: false, enrolBy: null, blocked: false });
    h.clock.now += 10 * TWO_FACTOR_GRACE_MS;
    expect((await json(await api(cookie, "/me"))).twoFactor.blocked).toBe(false);
    expect(h.db.select().from(schema.users).where(eq(schema.users.id, admin.id)).get()?.twoFactorGraceUntil).toBeNull();
  });
});

describe("require 2FA for everyone", () => {
  it("applies whatever the role: grace period, then only enrolment; it can't be turned off", async () => {
    const { h, env, api, auth, enrol, viewer, admin } = await setup({ require2fa: "everyone" });
    const cookie = (await h.login("viewer@example.com")).cookie;
    expect((await json(await api(cookie, "/me"))).twoFactor).toEqual({ enabled: false, required: true, enrolBy: new Date(h.clock.now + TWO_FACTOR_GRACE_MS).toISOString(), blocked: false });
    const adminCookie = (await h.login("admin@example.com")).cookie;
    expect((await json(await api(adminCookie, `/users/${viewer.id}`))).user.twoFactor).toMatchObject({ required: true, blocked: false });
    expect((await json(await api(adminCookie, `/users/${admin.id}`))).user.twoFactor.required).toBe(true);

    h.clock.now += TWO_FACTOR_GRACE_MS + 1;
    const blocked = await api(cookie, `/environments/${env.id}/containers`);
    expect(blocked.status).toBe(403);
    expect((await json(blocked)).error.code).toBe("two_factor_required");
    const enrolled = (await enrol(cookie)).cookie;
    expect((await api(enrolled, `/environments/${env.id}/containers`)).status).toBe(200);
    expect((await auth(enrolled, "/two-factor/disable", { password: PASSWORD })).status).toBe(403);
  });
});

describe("one-time notices", () => {
  const notices = async (api: Awaited<ReturnType<typeof setup>>["api"], cookie: string) => (await json(await api(cookie, "/me"))).notices as string[];

  it("the account note shows until dismissed, per user, and never again; audited", async () => {
    const { h, api, viewer } = await setup();
    const cookie = (await h.login("viewer@example.com")).cookie;
    const adminCookie = (await h.login("admin@example.com")).cookie;
    expect(await notices(api, cookie)).toEqual(["2fa_account"]);
    const res = await api(cookie, "/me/notices/2fa_account/dismiss", { method: "POST" });
    expect(await json(res)).toEqual({ notices: [] });
    // Kept on the server: a new sign-in (another browser) doesn't bring it back.
    expect(await notices(api, (await h.login("viewer@example.com")).cookie)).toEqual([]);
    expect(await notices(api, adminCookie)).toEqual(["2fa_account"]);
    // Dismissing twice is harmless; unknown notices and signed-out requests are refused.
    expect((await api(cookie, "/me/notices/2fa_account/dismiss", { method: "POST" })).status).toBe(200);
    expect((await api(cookie, "/me/notices/nope/dismiss", { method: "POST" })).status).toBe(400);
    expect((await h.request(h.app, "/api/me/notices/2fa_account/dismiss", { method: "POST" })).status).toBe(401);
    expect(h.auditRows().find((r) => r.action === "account.notice_dismiss")).toMatchObject({ outcome: "success", userId: viewer.id, metadata: { notice: "2fa_account" } });
  });

  it("turning 2FA on retires the recommendations for good, even if it's turned off later", async () => {
    const { h, api, auth, enrol } = await setup();
    let { cookie } = await enrol((await h.login("viewer@example.com")).cookie);
    expect(await notices(api, cookie)).toEqual([]);
    const off = await auth(cookie, "/two-factor/disable", { password: PASSWORD });
    cookie = mergeCookies(cookie, off);
    expect((await json(await api(cookie, "/me"))).twoFactor.enabled).toBe(false);
    expect(await notices(api, cookie)).toEqual([]);
    const steps = (await json(await api(cookie, "/me/onboarding"))).onboarding.steps as { id: string }[];
    expect(steps.map((s) => s.id)).not.toContain("two_factor");
  });

  it("where 2FA is required, the banner says so: no recommendation on top", async () => {
    const { h, api } = await setup({ require2fa: "admins" });
    expect(await notices(api, (await h.login("admin@example.com")).cookie)).toEqual([]);
    expect(await notices(api, (await h.login("viewer@example.com")).cookie)).toEqual(["2fa_account"]);
  });

  it("the upgrade note shows to admins who can change the setting, until dismissed or until someone changes it", async () => {
    const { h, env, api, admin, viewer } = await setup({ require2fa: "admins" });
    const other = await h.createUser("other@example.com", [{ role: "admin" }]);
    const scoped = await h.createUser("scoped@example.com", [{ role: "admin", environmentId: env.id }]);
    // What the 0.8 migration leaves (viewer and scoped: demoted since).
    for (const u of [admin, other, scoped, viewer]) {
      h.db.insert(schema.userNotices).values({ userId: u.id, notice: "2fa_optional", createdAt: new Date(h.clock.now), dismissedAt: null }).run();
    }
    const cookies = { admin: (await h.login("admin@example.com")).cookie, other: (await h.login("other@example.com")).cookie };
    expect(await notices(api, cookies.admin)).toEqual(["2fa_optional"]);
    expect(await notices(api, (await h.login("scoped@example.com")).cookie)).toEqual([]);
    expect(await notices(api, (await h.login("viewer@example.com")).cookie)).toEqual(["2fa_account"]);

    await api(cookies.admin, "/me/notices/2fa_optional/dismiss", { method: "POST" });
    expect(await notices(api, cookies.admin)).toEqual([]);
    expect(await notices(api, cookies.other)).toEqual(["2fa_optional"]);
    await api(cookies.admin, "/settings", { method: "PATCH", json: { "security.require_2fa": "everyone" } });
    expect(await notices(api, cookies.other)).toEqual([]);
  });
});

describe("admin reset of a user's 2FA", () => {
  it("removes 2FA, signs the user out, restarts the grace period; audited", async () => {
    const { h, enrol, passwordStep, api, viewer } = await setup();
    const { cookie: viewerCookie } = await enrol((await h.login("viewer@example.com")).cookie);
    const admin = (await h.login("admin@example.com")).cookie;

    expect((await api(viewerCookie, `/users/${viewer.id}/two-factor/reset`, { json: { confirm: "viewer@example.com" } })).status).toBe(403);
    expect((await api(admin, `/users/${viewer.id}/two-factor/reset`, { json: { confirm: "nope" } })).status).toBe(400);
    const res = await api(admin, `/users/${viewer.id}/two-factor/reset`, { json: { confirm: "viewer@example.com" } });
    expect(res.status).toBe(200);
    expect((await json(res)).user.twoFactorEnabled).toBe(false);
    expect(h.db.select().from(schema.twoFactors).where(eq(schema.twoFactors.userId, viewer.id)).all()).toEqual([]);
    expect((await api(viewerCookie, "/me")).status).toBe(401);
    // Password alone signs in again.
    const step = await passwordStep("viewer@example.com");
    expect(step.body.twoFactorRedirect).toBeUndefined();
    expect(step.res.status).toBe(200);
    const row = h.auditRows().filter((r) => r.action === "users.2fa_reset").at(-1);
    expect(row).toMatchObject({ outcome: "success", targetRef: viewer.id });
    expect(row?.metadata).toMatchObject({ wasEnabled: true, sessionsRevoked: 1 });
  });
});
