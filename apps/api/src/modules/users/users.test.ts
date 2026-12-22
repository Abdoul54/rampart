import { createHash } from "node:crypto";
import { eq, schema } from "@rampart/db";
import { type Role, USER_LINK_TTL_MS, WS_CLOSE } from "@rampart/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, FakeEngine, onlineDocker, PASSWORD } from "../../test/harness.ts";

const SOCK = "unix:///var/run/a.sock";
const OTHER = "unix:///var/run/b.sock";
const NEW_PASSWORD = "a-brand-new-passphrase-42";
const json = async (res: Response) => (await res.json()) as Record<string, any>;

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (stops.length) await stops.pop()?.();
});

type Grant = { role: Role; env?: "a" | "b" };

async function setup(people: Record<string, Grant[]> = { admin: [{ role: "admin" }] }, opts: Parameters<typeof createHarness>[0] = {}) {
  const h = createHarness(opts);
  const engine = new FakeEngine();
  const web = engine.add({ name: "web", image: "shop:1" });
  h.docker.set(SOCK, onlineDocker({}, engine));
  h.docker.set(OTHER, onlineDocker({}, new FakeEngine()));
  const a = h.environments.create({ name: "alpha", endpoint: SOCK });
  const b = h.environments.create({ name: "bravo", endpoint: OTHER });
  const envs = { a: a.id, b: b.id };
  const cookie: Record<string, string> = {};
  const ids: Record<string, string> = {};
  for (const [name, grants] of Object.entries(people)) {
    const u = await h.createUser(`${name}@example.com`, grants.map((g) => ({ role: g.role, ...(g.env ? { environmentId: envs[g.env] } : {}) })));
    ids[name] = u.id;
    cookie[name] = (await h.login(`${name}@example.com`)).cookie;
  }
  const call = (who: string | null, method: string, path: string, body?: unknown) =>
    h.request(h.app, `/api${path}`, { method, ...(who ? { cookie: cookie[who] } : {}), ...(body !== undefined ? { json: body } : {}) });
  const get = (who: string | null, path: string) => call(who, "GET", path);
  const post = (who: string | null, path: string, body: unknown = {}) => call(who, "POST", path, body);
  const grantsOf = async (id: string) => (await json(await get("admin", `/users/${id}`))).user.grantsDetail as { id: string; role: Role; environmentId: string | null }[];
  const tokenOf = (path: string) => path.split("#")[1] ?? "";
  return { h, engine, web, a, b, envs, cookie, ids, call, get, post, grantsOf, tokenOf };
}

const actions = (h: ReturnType<typeof createHarness>, prefix: string) =>
  h.auditRows().filter((r) => r.action.startsWith(prefix)).map((r) => [r.action, r.outcome]);

describe("permissions", () => {
  it("users:read and users:manage need a global admin grant", async () => {
    const { get, post, ids } = await setup({
      admin: [{ role: "admin" }],
      scopedAdmin: [{ role: "admin", env: "a" }],
      op: [{ role: "operator" }],
      viewer: [{ role: "viewer" }],
    });
    for (const who of ["scopedAdmin", "op", "viewer"]) {
      expect((await get(who, "/users")).status).toBe(403);
      expect((await get(who, `/users/${ids.admin}`)).status).toBe(403);
      expect((await get(who, `/users/${ids.admin}/sessions`)).status).toBe(403);
      expect((await post(who, "/users", { name: "X", email: "x@example.com", grants: [] })).status).toBe(403);
      expect((await post(who, `/users/${ids.viewer}/links`)).status).toBe(403);
      expect((await post(who, `/users/${ids.viewer}/disable`, { confirm: "viewer@example.com" })).status).toBe(403);
      expect((await post(who, `/users/${ids.viewer}/grants`, { role: "admin", environmentId: null })).status).toBe(403);
      expect((await post(who, `/users/${ids.viewer}/two-factor/reset`, { confirm: "viewer@example.com" })).status).toBe(403);
      expect((await get(who, "/settings")).status).toBe(403);
    }
    expect((await get(null, "/users")).status).toBe(401);
    expect((await get("admin", "/users")).status).toBe(200);
    // Nobody could promote themselves: the viewer still only has their grant.
    expect((await json(await get("viewer", "/me"))).roles).toEqual([{ role: "viewer", environmentId: null }]);
  });

  it("lists users with status, a roles summary, 2FA and last activity; effective permissions per environment", async () => {
    const { get, ids, a, h } = await setup({ admin: [{ role: "admin" }], op: [{ role: "operator", env: "a" }, { role: "viewer", env: "b" }] });
    const list = (await json(await get("admin", "/users"))).users as Record<string, any>[];
    expect(list.map((u) => [u.email, u.status, u.twoFactorEnabled])).toEqual([
      ["admin@example.com", "active", false],
      ["op@example.com", "active", false],
    ]);
    expect(list[0]?.lastActiveAt).toBe(new Date(h.clock.now).toISOString());
    const op = (await json(await get("admin", `/users/${ids.op}`))).user;
    expect(op.grants.map((g: any) => [g.role, g.environmentName])).toEqual([
      ["operator", "alpha"],
      ["viewer", "bravo"],
    ]);
    expect(op.globalPermissions).toEqual([]);
    const alpha = op.effective.find((e: any) => e.environmentId === a.id);
    expect(alpha.permissions).toContain("containers:operate");
    expect(alpha.permissions).not.toContain("containers:exec");
    const bravo = op.effective.find((e: any) => e.environmentName === "bravo");
    expect(bravo.permissions).toContain("containers:read");
    expect(bravo.permissions).not.toContain("containers:operate");
    // Never a password hash, session token or 2FA secret.
    expect(JSON.stringify(op)).not.toMatch(/password|token|secret/i);
  });
});

describe("invites", () => {
  it("one-time link: hashed at rest, shown once, single use; the invitee sets a password and signs in", async () => {
    const { h, post, get, tokenOf, a } = await setup();
    const res = await post("admin", "/users", { name: "Olive", email: "Olive@Example.com", grants: [{ role: "operator", environmentId: a.id }] });
    expect(res.status).toBe(201);
    const { user, link } = await json(res);
    expect(user).toMatchObject({ email: "olive@example.com", status: "invited" });
    expect(link.path).toMatch(/^\/invite#[A-Za-z0-9_-]{43}$/);
    expect(new Date(link.expiresAt).getTime() - h.clock.now).toBe(USER_LINK_TTL_MS);
    const token = tokenOf(link.path);

    // Only the SHA-256 is stored; the token appears nowhere in the database.
    const row = h.db.select().from(schema.userLinks).where(eq(schema.userLinks.userId, user.id)).get();
    expect(row?.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
    const dump = JSON.stringify([h.db.select().from(schema.userLinks).all(), h.auditRows()]);
    expect(dump).not.toContain(token);
    // Shown once: the user page doesn't repeat it.
    expect(JSON.stringify(await json(await get("admin", `/users/${user.id}`)))).not.toContain(token);

    // Can't sign in before accepting (no password yet).
    expect((await h.login("olive@example.com")).res.status).toBe(401);

    expect(await json(await post(null, "/links/preview", { token }))).toMatchObject({ link: { kind: "invite", email: "olive@example.com", name: "Olive" } });
    expect((await post(null, "/links/accept", { token, password: "short" })).status).toBe(400);
    expect((await post(null, "/links/accept", { token, password: NEW_PASSWORD })).status).toBe(200);
    expect((await h.login("olive@example.com", NEW_PASSWORD)).res.status).toBe(200);

    // Single use.
    // From a fresh IP: anonymous failures are capped at one audit row per IP per window.
    const again = await h.request(h.app, "/api/links/accept", { json: { token, password: "another-long-password" }, ip: "198.51.100.7" });
    expect(again.status).toBe(400);
    expect((await json(again)).error.code).toBe("link_invalid");
    expect((await post(null, "/links/preview", { token })).status).toBe(400);
    expect((await h.login("olive@example.com", "another-long-password")).res.status).toBe(401);
    expect((await json(await get("admin", `/users/${user.id}`))).user.status).toBe("active");

    expect(actions(h, "users.invite")).toEqual([
      ["users.invite", "success"],
      ["users.invite_accept", "success"],
    ]);
    expect(actions(h, "users.link_use")).toEqual([["users.link_use", "error"]]);
    const invite = h.auditRows().find((r) => r.action === "users.invite");
    expect(invite).toMatchObject({ targetRef: user.id });
    expect(invite?.metadata).toMatchObject({ email: "olive@example.com", grants: [{ role: "operator", environmentId: a.id }] });
    const accepted = h.auditRows().find((r) => r.action === "users.invite_accept");
    expect(accepted?.userId).toBe(user.id);
  });

  it("expires after 72 hours; the expiry is audited once; a new link replaces the old one", async () => {
    const { h, post, get, tokenOf } = await setup();
    const { user, link } = await json(await post("admin", "/users", { name: "Pat", email: "pat@example.com", grants: [] }));
    const first = tokenOf(link.path);
    const second = tokenOf((await json(await post("admin", `/users/${user.id}/links`))).link.path);
    expect((await post(null, "/links/preview", { token: first })).status).toBe(400); // replaced
    expect((await post(null, "/links/preview", { token: second })).status).toBe(200);

    h.clock.now += USER_LINK_TTL_MS + 1;
    const expired = await post(null, "/links/accept", { token: second, password: NEW_PASSWORD });
    expect(expired.status).toBe(400);
    expect((await json(expired)).error.message).toMatch(/expired/);
    expect((await json(await get("admin", `/users/${user.id}`))).user.status).toBe("invite_expired");

    expect(h.users.sweepExpiredLinks()).toBe(1);
    expect(h.users.sweepExpiredLinks()).toBe(0);
    const rows = h.auditRows().filter((r) => r.action === "users.invite_expired");
    expect(rows).toHaveLength(1); // the replaced link was revoked, not expired
    expect(rows[0]).toMatchObject({ userId: null, targetRef: user.id, outcome: "success" });
    expect(rows[0]?.metadata).toMatchObject({ actor: "system" });
  });

  it("refuses a duplicate email and a grant on an unknown environment", async () => {
    const { post } = await setup();
    expect((await post("admin", "/users", { name: "A", email: "ADMIN@example.com", grants: [] })).status).toBe(409);
    expect((await post("admin", "/users", { name: "A", email: "new@example.com", grants: [{ role: "viewer", environmentId: "nope" }] })).status).toBe(400);
  });
});

describe("password reset links", () => {
  it("sets a new password, signs out every session, single use", async () => {
    const { h, post, get, ids, cookie, tokenOf } = await setup({ admin: [{ role: "admin" }], op: [{ role: "operator" }] });
    const { link } = await json(await post("admin", `/users/${ids.op}/links`));
    expect(link.kind).toBe("password_reset");
    expect(link.path).toMatch(/^\/reset-password#/);
    const token = tokenOf(link.path);
    expect((await post(null, "/links/accept", { token, password: NEW_PASSWORD })).status).toBe(200);
    expect((await get("op", "/me")).status).toBe(401); // old session gone
    expect((await h.login("op@example.com")).res.status).toBe(401);
    expect((await h.login("op@example.com", NEW_PASSWORD)).res.status).toBe(200);
    expect((await post(null, "/links/accept", { token, password: "yet-another-password-1" })).status).toBe(400);
    expect(actions(h, "users.reset_link")).toEqual([
      ["users.reset_link_create", "success"],
      ["users.reset_link_use", "success"],
    ]);
    expect(cookie.op).toBeTruthy();
  });

  it("public link routes are rate limited per IP", async () => {
    const { post } = await setup(undefined, { linkLimit: { max: 3, windowMs: 60_000 } });
    const token = "A".repeat(43);
    for (let i = 0; i < 3; i++) expect((await post(null, "/links/preview", { token })).status).toBe(400);
    expect((await post(null, "/links/preview", { token })).status).toBe(429);
  });
});

describe("disable and enable", () => {
  it("revokes sessions, closes sockets, revokes unused links; sign-in gets the wrong-password error; the audit row says why", async () => {
    const { h, post, get, ids, cookie, tokenOf, url } = await withSockets();
    const reset = tokenOf((await json(await post("admin", `/users/${ids.op}/links`))).link.path);
    const socket = opened(await h.openSocket(url(), { cookie: cookie.op }));

    expect((await post("admin", `/users/${ids.op}/disable`, { confirm: "someone@example.com" })).status).toBe(400);
    const res = await post("admin", `/users/${ids.op}/disable`, { confirm: "op@example.com" });
    expect(res.status).toBe(200);
    expect((await json(res)).user.status).toBe("disabled");

    // Immediately: no session, socket closed, link dead.
    expect((await get("op", "/me")).status).toBe(401);
    expect((await socket.closed).code).toBe(WS_CLOSE.sessionRevoked);
    const preview = await post(null, "/links/preview", { token: reset });
    expect((await json(preview)).error.code).toBe("link_invalid");
    expect((await post(null, "/links/accept", { token: reset, password: NEW_PASSWORD })).status).toBe(400);

    // Same response as a wrong password, so a disabled account can't be told apart.
    const signIn = (email: string, password: string, ip: string) =>
      h.request(h.app, "/api/auth/sign-in/email", { json: { email, password }, ip });
    const disabled = await signIn("op@example.com", PASSWORD, "198.51.100.20");
    const wrong = await signIn("admin@example.com", "not-the-password-at-all", "198.51.100.21");
    expect(disabled.status).toBe(401);
    expect(await disabled.json()).toEqual(await wrong.json());
    expect(disabled.headers.getSetCookie().join()).not.toMatch(/session_token=[^;]/);
    const login = h.auditRows().filter((r) => r.action === "auth.login").at(-2);
    expect(login).toMatchObject({ outcome: "denied", targetRef: ids.op });
    expect(login?.metadata).toMatchObject({ reason: "account_disabled", email: "op@example.com" });

    expect(await json(await post("admin", `/users/${ids.op}/enable`))).toMatchObject({ user: { status: "active" } });
    expect((await h.login("op@example.com")).res.status).toBe(200);
    expect(actions(h, "users.disable").concat(actions(h, "users.enable"))).toEqual([
      ["users.disable", "error"],
      ["users.disable", "success"],
      ["users.enable", "success"],
    ]);
    expect(h.auditRows().find((r) => r.action === "users.disable" && r.outcome === "success")?.metadata).toMatchObject({ sessionsRevoked: 1, linksRevoked: 1 });
  });

  it("disabling revokes an outstanding invite too", async () => {
    const { h, post, tokenOf } = await setup();
    const { user, link } = await json(await post("admin", "/users", { name: "Q", email: "q@example.com", grants: [] }));
    expect((await post("admin", `/users/${user.id}/disable`, { confirm: "q@example.com" })).status).toBe(200);
    const row = h.db.select().from(schema.userLinks).where(eq(schema.userLinks.userId, user.id)).get();
    expect(row?.revokedAt).not.toBeNull();
    expect((await post(null, "/links/accept", { token: tokenOf(link.path), password: NEW_PASSWORD })).status).toBe(400);
    // Re-enabling doesn't bring the old link back.
    await post("admin", `/users/${user.id}/enable`);
    expect((await post(null, "/links/preview", { token: tokenOf(link.path) })).status).toBe(400);
    // A disabled user gets no new link.
    await post("admin", `/users/${user.id}/disable`, { confirm: "q@example.com" });
    expect((await post("admin", `/users/${user.id}/links`)).status).toBe(409);
  });

  it("a disabled-account sign-in is audited even right after a wrong password from the same IP", async () => {
    const { h, post, ids } = await setup({ admin: [{ role: "admin" }], op: [{ role: "operator" }] });
    await post("admin", `/users/${ids.op}/disable`, { confirm: "op@example.com" });
    const ip = "198.51.100.77";
    const signIn = (email: string, password: string) => h.request(h.app, "/api/auth/sign-in/email", { json: { email, password }, ip });
    // The wrong password takes this IP's one anonymous-failure row for the window...
    expect((await signIn("admin@example.com", "not-the-password-at-all")).status).toBe(401);
    expect((await signIn("nobody@example.com", "not-the-password-at-all")).status).toBe(401);
    // ...but the disabled account's attempt still gets its own row, with the real reason.
    expect((await signIn("op@example.com", PASSWORD)).status).toBe(401);
    const rows = h.auditRows().filter((r) => r.action === "auth.login" && r.ip === ip);
    expect(rows.map((r) => [r.targetRef ?? null, r.metadata?.reason])).toEqual([
      [null, "INVALID_EMAIL_OR_PASSWORD"],
      [ids.op, "account_disabled"],
    ]);
  });
});

describe("last-admin protection", () => {
  it("covers disable, removing, demoting and rescoping the last enabled global admin, including yourself", async () => {
    const { h, post, call, ids, grantsOf, a } = await setup({ admin: [{ role: "admin" }], op: [{ role: "operator" }] });
    const [grant] = await grantsOf(ids.admin ?? "");
    const path = `/users/${ids.admin}/grants/${grant?.id}`;

    const refused = async (res: Response) => {
      expect(res.status).toBe(409);
      expect((await json(res)).error.message).toMatch(/no enabled admin/);
    };
    await refused(await post("admin", `/users/${ids.admin}/disable`, { confirm: "admin@example.com" }));
    await refused(await call("admin", "DELETE", path));
    await refused(await call("admin", "PATCH", path, { role: "operator", environmentId: null }));
    await refused(await call("admin", "PATCH", path, { role: "admin", environmentId: a.id }));

    // An invited admin (no password yet) and a disabled admin don't count.
    const invited = (await json(await post("admin", "/users", { name: "I", email: "i@example.com", grants: [{ role: "admin", environmentId: null }] }))).user;
    await refused(await call("admin", "DELETE", path));
    await post("admin", `/users/${ids.op}/grants`, { role: "admin", environmentId: null });
    await post("admin", `/users/${ids.op}/disable`, { confirm: "op@example.com" });
    await refused(await call("admin", "DELETE", path));
    // A scoped admin doesn't count either.
    await post("admin", `/users/${invited.id}/disable`, { confirm: "i@example.com" });
    await post("admin", `/users/${ids.op}/enable`);
    const opAdmin = (await grantsOf(ids.op ?? "")).find((g) => g.role === "admin");
    await call("admin", "PATCH", `/users/${ids.op}/grants/${opAdmin?.id}`, { role: "admin", environmentId: a.id });
    await refused(await call("admin", "DELETE", path));

    // With another enabled global admin, demoting yourself is fine.
    await call("admin", "PATCH", `/users/${ids.op}/grants/${opAdmin?.id}`, { role: "admin", environmentId: null });
    const ok = await call("admin", "PATCH", path, { role: "viewer", environmentId: null });
    expect(ok.status).toBe(200);
    // ...and now the other one is the last.
    expect((await h.login("op@example.com")).res.status).toBe(200);
    const opCookie = (await h.login("op@example.com")).cookie;
    const last = await h.request(h.app, `/api/users/${ids.op}/disable`, { json: { confirm: "op@example.com" }, cookie: opCookie });
    expect(last.status).toBe(409);
    // Nothing was half-applied by the refused calls.
    expect(h.db.select().from(schema.users).where(eq(schema.users.id, ids.admin ?? "")).get()?.disabledAt).toBeNull();
    expect(actions(h, "users.grant_remove").every(([, o]) => o === "error")).toBe(true);
  });

  it("two admins demoting each other at once: one of them stays admin", async () => {
    const { call, ids, grantsOf, h } = await setup({ admin: [{ role: "admin" }], second: [{ role: "admin" }] });
    const g1 = (await grantsOf(ids.admin ?? ""))[0]?.id;
    const g2 = (await grantsOf(ids.second ?? ""))[0]?.id;
    const results = await Promise.all([
      call("admin", "DELETE", `/users/${ids.second}/grants/${g2}`),
      call("second", "DELETE", `/users/${ids.admin}/grants/${g1}`),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
    const admins = h.db.select().from(schema.userRoles).where(eq(schema.userRoles.roleId, "admin")).all();
    expect(admins).toHaveLength(1);
  });
});

describe("grants", () => {
  it("add, change, remove: HTTP access follows immediately", async () => {
    const { h, call, post, get, ids, grantsOf, a, b } = await setup({ admin: [{ role: "admin" }], op: [{ role: "operator", env: "a" }] });
    expect((await get("op", `/environments/${a.id}/containers`)).status).toBe(200);
    expect((await get("op", `/environments/${b.id}/containers`)).status).toBe(403);

    const added = await post("admin", `/users/${ids.op}/grants`, { role: "viewer", environmentId: b.id });
    expect(added.status).toBe(201);
    expect((await get("op", `/environments/${b.id}/containers`)).status).toBe(200);
    expect((await post("admin", `/users/${ids.op}/grants`, { role: "viewer", environmentId: b.id })).status).toBe(409);

    const opGrant = (await grantsOf(ids.op ?? "")).find((g) => g.role === "operator");
    const changed = await call("admin", "PATCH", `/users/${ids.op}/grants/${opGrant?.id}`, { role: "viewer", environmentId: a.id });
    expect(changed.status).toBe(200);
    expect((await post("op", `/environments/${a.id}/containers/${"w".padEnd(64, "0")}/restart`)).status).toBe(403);

    for (const g of await grantsOf(ids.op ?? "")) expect((await call("admin", "DELETE", `/users/${ids.op}/grants/${g.id}`)).status).toBe(200);
    expect((await get("op", `/environments/${a.id}/containers`)).status).toBe(403);
    expect((await get("op", "/environments")).status).toBe(200);
    expect((await json(await get("op", "/environments"))).environments).toEqual([]);

    expect(actions(h, "users.grant")).toEqual([
      ["users.grant_add", "success"],
      ["users.grant_add", "error"],
      ["users.grant_change", "success"],
      ["users.grant_remove", "success"],
      ["users.grant_remove", "success"],
    ]);
    const change = h.auditRows().find((r) => r.action === "users.grant_change");
    expect(change?.metadata).toMatchObject({ before: { role: "operator", environmentId: a.id }, after: { role: "viewer", environmentId: a.id } });
  });

  it("open sockets lose access the moment a grant changes", async () => {
    const { h, call, ids, cookie, url, grantsOf } = await withSockets();
    const socket = opened(await h.openSocket(url(), { cookie: cookie.op }));
    const g = (await grantsOf(ids.op ?? ""))[0];
    // Viewers can't read logs: demoting closes the logs stream right away.
    expect((await call("admin", "PATCH", `/users/${ids.op}/grants/${g?.id}`, { role: "viewer", environmentId: g?.environmentId ?? null })).status).toBe(200);
    expect(await socket.closed).toEqual({ code: WS_CLOSE.permissionRevoked, reason: "permission_revoked" });
    expect((await h.openSocket(url(), { cookie: cookie.op })).status).toBe(403);
  });
});

describe("sessions", () => {
  it("admins list and revoke a user's sessions; tokens never leave the API", async () => {
    const { h, get, call, ids } = await setup({ admin: [{ role: "admin" }], op: [{ role: "operator" }] });
    const second = (await h.login("op@example.com", PASSWORD)).cookie;
    const list = (await json(await get("admin", `/users/${ids.op}/sessions`))).sessions as Record<string, any>[];
    expect(list).toHaveLength(2);
    expect(Object.keys(list[0] ?? {}).sort()).toEqual(["createdAt", "current", "expiresAt", "id", "ipAddress", "lastActiveAt", "userAgent"]);
    const token = h.db.select().from(schema.sessions).all()[0]?.token ?? "";
    expect(JSON.stringify(list)).not.toContain(token);

    expect((await call("admin", "DELETE", `/users/${ids.op}/sessions/${list[0]?.id}`)).status).toBe(200);
    expect((await call("admin", "DELETE", `/users/${ids.op}/sessions/${list[0]?.id}`)).status).toBe(404);
    expect((await json(await get("admin", `/users/${ids.op}/sessions`))).sessions).toHaveLength(1);
    expect(await json(await call("admin", "DELETE", `/users/${ids.op}/sessions`))).toEqual({ revoked: 1 });
    expect((await h.request(h.app, "/api/me", { cookie: second })).status).toBe(401);
    expect(actions(h, "users.session")).toEqual([
      ["users.session_revoke", "success"],
      ["users.session_revoke", "error"],
      ["users.sessions_revoke", "success"],
    ]);
  });
});

describe("settings", () => {
  const KEY = "security.require_2fa";

  it("requiring 2FA is off by default; admins set it for admins or everyone; audited with before and after", async () => {
    const { h, call, get } = await setup({ admin: [{ role: "admin" }], op: [{ role: "operator" }] });
    expect((await json(await get("admin", "/settings"))).settings).toEqual({ [KEY]: "off" });
    expect((await call("op", "PATCH", "/settings", { [KEY]: "admins" })).status).toBe(403);
    expect(await json(await call("admin", "PATCH", "/settings", { [KEY]: "admins" }))).toEqual({ settings: { [KEY]: "admins" } });
    expect(await json(await call("admin", "PATCH", "/settings", { [KEY]: "everyone" }))).toEqual({ settings: { [KEY]: "everyone" } });
    for (const bad of [{ unknown: true }, { [KEY]: "sometimes" }, { [KEY]: true }]) {
      expect((await call("admin", "PATCH", "/settings", bad)).status).toBe(400);
    }
    const rows = h.auditRows().filter((r) => r.action === "settings.update");
    expect(rows.filter((r) => r.outcome === "success").map((r) => r.metadata?.changed)).toEqual([
      { [KEY]: { from: "off", to: "admins" } },
      { [KEY]: { from: "admins", to: "everyone" } },
    ]);
    expect(rows.filter((r) => r.outcome === "denied")).toHaveLength(1);
  });

  describe("security.require_2fa_admins, the name before 0.8 (accepted until 0.9.0)", () => {
    const OLD = "security.require_2fa_admins";
    const warnings = () => vi.spyOn(console, "warn").mockImplementation(() => {});
    afterEach(() => vi.restoreAllMocks());

    it("true raises off to admins and false means off, saved under the new name", async () => {
      warnings();
      const { h, call, get } = await setup({ admin: [{ role: "admin" }] });
      expect(await json(await call("admin", "PATCH", "/settings", { [OLD]: true }))).toEqual({ settings: { [KEY]: "admins" } });
      expect(h.settings.get(KEY)).toBe("admins");
      expect(await json(await call("admin", "PATCH", "/settings", { [OLD]: false }))).toEqual({ settings: { [KEY]: "off" } });
      expect((await json(await get("admin", "/settings"))).settings).toEqual({ [KEY]: "off" });
      expect(h.db.select().from(schema.appSettings).all().map((r) => r.key)).toEqual([KEY]);
    });

    it("true never narrows the requirement: only off is raised", async () => {
      const warn = warnings();
      const { h, call } = await setup({ admin: [{ role: "admin" }] });
      for (const kept of ["admins", "everyone"] as const) {
        await call("admin", "PATCH", "/settings", { [KEY]: kept });
        warn.mockClear();
        expect(await json(await call("admin", "PATCH", "/settings", { [OLD]: true }))).toEqual({ settings: { [KEY]: kept } });
        expect(h.settings.get(KEY)).toBe(kept);
        // The setting to send instead keeps it too: following the warning doesn't narrow it either.
        expect(warn.mock.calls.map(([m]) => m)).toEqual([expect.stringContaining(`{"security.require_2fa": "${kept}"}`)]);
        expect(h.auditRows().filter((r) => r.action === "settings.update").at(-1)?.metadata).toEqual(expect.objectContaining({ changed: {}, deprecated: [OLD] }));
      }
      expect(await json(await call("admin", "PATCH", "/settings", { [OLD]: false }))).toEqual({ settings: { [KEY]: "off" } });
    });

    it("warns in the API log each time, naming the new setting and when the old one goes", async () => {
      const warn = warnings();
      const { call } = await setup({ admin: [{ role: "admin" }] });
      await call("admin", "PATCH", "/settings", { [KEY]: "admins" });
      expect(warn).not.toHaveBeenCalled();
      // Even when it changes nothing: the script sending it still has to be updated.
      await call("admin", "PATCH", "/settings", { [OLD]: true });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/security\.require_2fa_admins.*deprecated.*0\.9\.0.*"security\.require_2fa": "admins"/);
    });

    it("the audit row has the real change, and that the old name was used", async () => {
      warnings();
      const { h, call } = await setup({ admin: [{ role: "admin" }] });
      await call("admin", "PATCH", "/settings", { [OLD]: true });
      expect(h.auditRows().filter((r) => r.action === "settings.update").map((r) => r.metadata)).toEqual([
        expect.objectContaining({ changed: { [KEY]: { from: "off", to: "admins" } }, deprecated: [OLD] }),
      ]);
    });

    it("refused with the new name, with anything but true or false, and without the permission", async () => {
      const warn = warnings();
      const { h, call } = await setup({ admin: [{ role: "admin" }], op: [{ role: "operator" }] });
      for (const bad of [{ [OLD]: true, [KEY]: "off" }, { [OLD]: "admins" }, { [OLD]: null }]) {
        expect((await call("admin", "PATCH", "/settings", bad)).status).toBe(400);
      }
      expect((await call("op", "PATCH", "/settings", { [OLD]: true })).status).toBe(403);
      expect(h.settings.get(KEY)).toBe("off");
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("requiring it starts fresh grace periods, and widening it leaves the running ones alone", async () => {
    const { h, call, ids } = await setup({ admin: [{ role: "admin" }], op: [{ role: "operator" }] });
    const grace = (who: string) => h.db.select().from(schema.users).where(eq(schema.users.id, ids[who] ?? "")).get()?.twoFactorGraceUntil ?? null;
    const setGrace = (who: string, at: number) => h.db.update(schema.users).set({ twoFactorGraceUntil: new Date(at) }).where(eq(schema.users.id, ids[who] ?? "")).run();
    // Left over from an earlier requirement: must not block anyone on the spot.
    setGrace("admin", 0);
    setGrace("op", 0);
    await call("admin", "PATCH", "/settings", { [KEY]: "admins" });
    expect([grace("admin"), grace("op")]).toEqual([null, null]);

    const running = h.clock.now + 60 * 60 * 1000;
    setGrace("admin", running);
    setGrace("op", 0);
    await call("admin", "PATCH", "/settings", { [KEY]: "everyone" });
    expect(grace("admin")?.getTime()).toBe(running);
    expect(grace("op")).toBeNull();

    setGrace("op", running);
    await call("admin", "PATCH", "/settings", { [KEY]: "admins" });
    expect(grace("admin")?.getTime()).toBe(running);
    expect(grace("op")).toBeNull();
  });
});

describe("onboarding: invite a teammate", () => {
  it("open for a lone admin, done after the first invite", async () => {
    const { get, post } = await setup();
    const invite = async () => (await json(await get("admin", "/me/onboarding"))).onboarding.steps.find((s: { id: string }) => s.id === "invite");
    expect(await invite()).toEqual({ id: "invite", done: false, href: "/settings/users?invite=1" });
    await post("admin", "/users", { name: "T", email: "t@example.com", grants: [] });
    expect((await invite()).done).toBe(true);
  });
});

// ------------------------------------------------------------------ helpers

async function withSockets() {
  const s = await setup({ admin: [{ role: "admin" }], op: [{ role: "operator", env: "a" }] });
  const server = await s.h.listen();
  stops.push(server.close);
  const url = () => `${server.ws}/ws/environments/${s.a.id}/containers/${s.web}/logs`;
  return { ...s, url };
}

const opened = <T extends { status: number }>(r: T) => {
  if (r.status !== 101) throw new Error(`expected an open socket, got ${r.status}`);
  return r as Extract<T, { status: 101 }> & { ws: import("ws").WebSocket; closed: Promise<{ code: number; reason: string }> };
};

describe("disabling several users at once", () => {
  const people: Record<string, Grant[]> = { admin: [{ role: "admin" }], op: [{ role: "operator" }], viewer: [{ role: "viewer" }] };
  const pick = (ids: Record<string, string>, ...names: string[]) => names.map((n) => ({ id: ids[n] ?? "", name: `${n}@example.com` }));

  it("needs the word typed; then each is disabled, signed out and audited on their own", async () => {
    const { h, ids, get, post } = await setup(people);
    const items = pick(ids, "op", "viewer");
    for (const confirm of [undefined, "", "remove", "op@example.com"]) {
      expect((await post("admin", "/users/bulk-disable", { items, confirm })).status, String(confirm)).toBe(400);
    }
    expect((await get("op", "/me")).status).toBe(200);

    const res = await post("admin", "/users/bulk-disable", { items, confirm: "disable" });
    expect(res.status).toBe(200);
    expect((await json(res)).result).toEqual({
      counts: { done: 2, skipped: 0, failed: 0 },
      results: [
        { id: ids.op, name: "op@example.com", status: "done", reason: null },
        { id: ids.viewer, name: "viewer@example.com", status: "done", reason: null },
      ],
    });
    for (const who of ["op", "viewer"]) expect((await get(who, "/me")).status).toBe(401);
    const rows = h.auditRows().filter((r) => r.outcome === "success" && r.action.includes("disable"));
    expect(rows.map((r) => [r.action, r.targetRef])).toEqual([["users.disable", ids.op], ["users.disable", ids.viewer], ["users.bulk_disable", null]]);
    expect(rows[0]).toMatchObject({ userId: ids.admin, targetType: "user", metadata: { email: "op@example.com", sessionsRevoked: 1, bulk: rows[2]?.metadata.bulk } });
    expect(rows[2]?.metadata).toMatchObject({ total: 2, done: 2, skipped: 0, failed: 0 });
  });

  it("skips your own account, whoever is disabled already, unknown, or changed since", async () => {
    const { h, ids, get, post } = await setup({ ...people, late: [{ role: "viewer" }] });
    h.users.disable({ id: ids.admin ?? "" }, ids.op ?? "", "op@example.com");
    const { result } = await json(
      await post("admin", "/users/bulk-disable", {
        items: [...pick(ids, "admin", "op"), { id: "nobody", name: "nobody@example.com" }, { id: ids.viewer, name: "old@example.com" }, ...pick(ids, "late")],
        confirm: "disable",
      }),
    );
    expect(result.results.map((r: any) => [r.status, r.reason])).toEqual([
      ["skipped", "Your own account"],
      ["skipped", "Already disabled"],
      ["skipped", "No longer there"],
      ["skipped", "Now viewer@example.com"],
      ["done", null],
    ]);
    expect((await get("admin", "/me")).status).toBe(200);
    expect((await get("viewer", "/me")).status).toBe(200);
  });

  it("is for global admins", async () => {
    const { ids, get, post } = await setup({ ...people, scoped: [{ role: "admin", env: "a" }] });
    for (const who of ["op", "viewer", "scoped"]) {
      expect((await post(who, "/users/bulk-disable", { items: pick(ids, "viewer"), confirm: "disable" })).status, who).toBe(403);
    }
    expect((await get("viewer", "/me")).status).toBe(200);
  });
});
