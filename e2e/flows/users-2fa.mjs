// Users and 2FA: optional and recommended on a fresh install (checklist step, account
// note, each dismissed for good), then required for admins: the grace banner and
// enrolment (QR, manual key, backup codes), required for everyone, the one-time note
// after an upgrade, sign-in with a code and with a backup code (once), ⌘K "Invite user", an
// operator accepting the link and seeing only their environment, a live demotion
// while streaming logs (no reload), revoking sessions, last-admin protection,
// disabling a user (generic sign-in error, links revoked), and a second admin
// past the grace period.
//
// Needs a fresh stack (--token) and --docker-host (it runs a `web` container that
// logs). With --data-dir it also checks what is stored (backup codes as hashes, no
// invite token) and moves an admin past the 2FA grace period in the database.
import { ADMIN, bodyText, freshTotpWindow, palette, PASSWORD, pick, sleep, totp, until } from "../lib.mjs";

const OLIVE = { name: "Olive Operator", email: "olive@example.test", password: "olive-staple-lantern-9" };
const BEA = { name: "Bea Admin", email: "bea@example.test" };
const EXPIRED = /not valid|expired/i;

/** @param {import("../lib.mjs").Run} run */
export default async function users2fa(run) {
  const { base } = run;
  // The log container the operator streams (in the stack's own daemon).
  run.docker("pull", "-q", "alpine:3.22");
  run.docker("run", "-d", "--name", "web", "--label", "rampart.e2e=1", "alpine:3.22", "sh", "-c", "while true; do echo tick; sleep 1; done");

  let admin = await run.setupAdmin();
  const api = (page, method, path, body) => run.api(page, method, path, body);
  const me = async (page) => (await api(page, "GET", "/me")).body;
  const signInPasswordOnly = async (page, email, password = PASSWORD) => {
    await run.signInSlot();
    await page.goto(`${base}/login`);
    await page.fill("#email", email);
    await page.fill("#password", password);
    await page.getByRole("button", { name: "Log in" }).click();
  };
  const audit = () => run.audit(admin);
  const envId = (await api(admin, "GET", "/environments")).body.environments[0].id;

  const onboarding = async (page) => (await api(page, "GET", "/me/onboarding")).body.onboarding.steps;
  const BANNER = /Two-factor authentication is required for your account/;
  const UPGRADE_NOTE = /Requiring two-factor authentication is now optional/;
  const RECOMMENDED = /someone who gets your password still can't log in/;
  /** Users → Require 2FA, as an admin does it. */
  const require2fa = async (option) => {
    await admin.goto(`${base}/settings/users`);
    await admin.waitForLoadState("networkidle");
    await pick(admin, "Require 2FA", option);
    return until(async () => new RegExp(`Require 2FA: ${option}`, "i").test(await bodyText(admin)), 5000);
  };

  // ===== A fresh install: 2FA is optional, recommended twice, each until dismissed -----
  let m = await me(admin);
  run.check(!m.twoFactor.required && !m.twoFactor.enabled && m.twoFactor.enrolBy === null, "fresh install: 2FA not required, no grace period");
  await admin.getByRole("button", { name: "Skip: Turn on two-factor" }).waitFor({ timeout: 20_000 }).catch(() => {}); // the checklist loads after the page
  let text = await bodyText(admin);
  run.check(!BANNER.test(text) && !UPGRADE_NOTE.test(text), "no 2FA banner, no upgrade note");
  run.check(/Turn on two-factor/.test(text), 'checklist: "Turn on two-factor" shown');
  const inviteStep = (await onboarding(admin)).find((s) => s.id === "invite");
  run.check(inviteStep && !inviteStep.done, 'checklist: "Invite a teammate" present, not done');
  await run.shot(admin, "01-fresh-checklist");
  await admin.getByRole("button", { name: "Skip: Turn on two-factor" }).click();
  run.check(await until(async () => !/Turn on two-factor/.test(await bodyText(admin)), 5000), "skipping that step removes it");
  await admin.reload();
  await admin.getByText("Getting started").waitFor();
  run.check(!(await onboarding(admin)).some((s) => s.id === "two_factor") && !/Turn on two-factor/.test(await bodyText(admin)), "it stays gone after a reload; the rest of the checklist stays");

  await admin.goto(`${base}/settings/account`);
  run.check(await until(async () => RECOMMENDED.test(await bodyText(admin)), 8000), "account page: 2FA recommended");
  await run.shot(admin, "02-account-recommended");
  await admin.getByRole("button", { name: "Dismiss the two-factor recommendation" }).click();
  run.check(await until(async () => !RECOMMENDED.test(await bodyText(admin)), 5000), "dismissing the note removes it");
  await admin.reload();
  await admin.getByRole("button", { name: "Set up two-factor authentication" }).waitFor();
  run.check(!RECOMMENDED.test(await bodyText(admin)), "it stays gone after a reload; setting 2FA up is still offered");

  // ===== Required for admins: 72 h grace, a banner -----------------------------------
  run.check(await require2fa("Admins only"), "Users: 2FA required for admins");
  await run.shot(admin, "03-require-2fa");
  m = await me(admin);
  run.check(m.twoFactor.required && Boolean(m.twoFactor.enrolBy), "required for the admin, with a grace period");
  const hoursLeft = (Date.parse(m.twoFactor.enrolBy) - Date.now()) / 3_600_000;
  run.check(hoursLeft > 71.5 && hoursLeft <= 72, `grace period is 72 h (${hoursLeft.toFixed(2)} h left)`);
  run.check(await until(async () => BANNER.test(await bodyText(admin)), 5000), "grace banner shown without a reload");
  await run.shot(admin, "04-grace-banner");

  // A second admin, for the past-grace check at the end.
  await run.addUser(admin, { ...BEA, grants: [{ role: "admin", environmentId: null }] });

  // ---- Enrol from the banner link: password → QR + manual key → code → backup codes
  await admin.getByRole("link", { name: /Set (it )?up/i }).first().click();
  await admin.waitForURL(/\/settings\/account/);
  await admin.fill("#tfa-password", PASSWORD);
  await admin.getByRole("button", { name: "Continue" }).click();
  const keyEl = admin.getByLabel("Manual setup key");
  await keyEl.waitFor();
  const adminKey = (await keyEl.innerText()).replace(/\s/g, "");
  run.must(/^[A-Z2-7]{32,}$/.test(adminKey), `manual key shown (${adminKey.length} chars)`);
  run.check(await admin.locator("svg[role=img], img[alt*='QR' i], svg[aria-label*='QR' i]").first().isVisible().catch(() => false), "QR code rendered");
  run.check(!(await admin.evaluate(() => performance.getEntriesByType("resource").some((r) => !r.name.startsWith(location.origin) && !r.name.startsWith("ws")))), "no third-party requests on the enrol page");
  await run.shot(admin, "05-enrol-scan");
  await admin.fill("#tfa-code", "000000");
  await admin.getByRole("button", { name: "Verify and turn on" }).click();
  run.check(await until(async () => (await admin.locator("[data-slot=alert]").count()) > 0, 5000), "a wrong code is refused");
  await admin.fill("#tfa-code", totp(adminKey));
  await admin.getByRole("button", { name: "Verify and turn on" }).click();
  const codes = admin.getByRole("list", { name: "Backup codes" });
  await codes.waitFor();
  const backupCodes = (await codes.locator("li").allInnerTexts()).map((s) => s.trim());
  run.check(backupCodes.length === 10, `10 backup codes shown once (${backupCodes.length})`);
  await run.shot(admin, "06-backup-codes");
  await admin.getByRole("button", { name: "I've saved them" }).click();
  // Turning 2FA on swaps the session for a new one. The page's presence socket
  // still holds the old one until the API's next socket check (every 30 s): it
  // must reconnect with the new session, not send a signed-in user to /login.
  const enrolledAt = admin.url();
  await sleep(33_000);
  run.check(admin.url() === enrolledAt, `after enrolling, the page stays put through the socket check (${admin.url()})`);
  m = await me(admin);
  run.check(m.twoFactor.enabled && !m.twoFactor.enrolBy, "2FA on; grace cleared");
  const db = run.db();
  if (db) {
    const stored = JSON.parse(db.prepare("select backup_codes from two_factors").get().backup_codes);
    run.check(backupCodes.every((c) => !stored.includes(c)) && stored.every((c) => c.startsWith("hmac1:")), "backup codes stored as hashes only");
  }
  await admin.reload();
  await admin.waitForLoadState("networkidle");
  run.check(!BANNER.test(await bodyText(admin)), "banner gone after enrolment");

  // ---- Sign in again: password, then a code; a backup code works once
  await freshTotpWindow();
  admin = await run.signIn(ADMIN.email, { totpKey: adminKey, label: "admin-2" });
  run.check((await me(admin)).user.email === ADMIN.email, "sign-in with password + TOTP code");
  const bk = await run.page("admin-backup");
  await signInPasswordOnly(bk, ADMIN.email);
  await bk.waitForURL(/\/login\/two-factor/);
  await run.shot(bk, "07-two-factor-login");
  await bk.getByRole("button", { name: /backup code/i }).click();
  await bk.fill("#code", backupCodes[0]);
  await bk.getByRole("button", { name: "Verify" }).click();
  run.check(await until(async () => !new URL(bk.url()).pathname.startsWith("/login"), 10_000), "a backup code signs in");
  const bk2 = await run.page("admin-backup-2");
  await signInPasswordOnly(bk2, ADMIN.email);
  await bk2.waitForURL(/\/login\/two-factor/);
  await bk2.getByRole("button", { name: /backup code/i }).click();
  await bk2.fill("#code", backupCodes[0]);
  await bk2.getByRole("button", { name: "Verify" }).click();
  run.check(
    (await until(async () => (await bk2.locator("[data-slot=alert]").count()) > 0, 8000)) && new URL(bk2.url()).pathname.startsWith("/login"),
    "the same backup code is refused the second time",
  );
  await bk.context().close();
  await bk2.context().close();

  // A second environment the operator gets no grant on (it needn't be reachable).
  const other = await api(admin, "POST", "/environments", { name: "elsewhere", endpoint: "tcp://127.0.0.1:9" });
  run.check(other.status === 201, `second environment added (${other.status})`);
  const otherId = other.body.environment?.id;

  // ===== ⌘K "Invite user": Olive, operator on "local" only -------------------------
  await admin.goto(`${base}/env/${envId}`);
  await palette(admin, "Invite user");
  await admin.keyboard.press("Enter");
  await admin.waitForURL(/\/settings\/users/);
  run.check(await admin.getByRole("dialog", { name: "Invite a user" }).waitFor().then(() => true, () => false), "⌘K: Invite user opens the invite dialog");
  await admin.fill("#invite-name", OLIVE.name);
  await admin.fill("#invite-email", OLIVE.email);
  await pick(admin, "Grant 1 role", "Operator");
  await pick(admin, "Grant 1 scope", "local");
  await run.shot(admin, "08-invite-dialog");
  await admin.getByRole("button", { name: "Create invite link" }).click();
  const linkInput = admin.getByRole("textbox", { name: "One-time link" });
  await linkInput.waitFor();
  const inviteUrl = await linkInput.inputValue();
  run.must(/\/invite#[A-Za-z0-9_-]{40,}$/.test(inviteUrl), `invite link shown once (${inviteUrl.replace(/#.*/, "#…")})`);
  const token = inviteUrl.split("#")[1];
  if (db) run.check(!JSON.stringify(db.prepare("select * from user_links").all()).includes(token), "the invite token isn't stored (hash only)");
  run.check(!JSON.stringify(await audit()).includes(token), "the invite token isn't in the audit log");
  await run.shot(admin, "09-invite-link");
  await admin.getByRole("button", { name: "Done" }).click();
  run.check(/Invited[\s\S]*Olive Operator[\s\S]*olive@example\.test/.test(await bodyText(admin)), "users list: Olive under Invited");
  run.check((await api(admin, "GET", "/me/onboarding")).body.onboarding.steps.find((s) => s.id === "invite")?.done === true, "checklist: invite step done");

  // ===== Olive accepts in a fresh browser -------------------------------------------
  const olive = await run.page("olive");
  await olive.goto(inviteUrl);
  await olive.getByRole("heading", { name: "Join Rampart" }).waitFor();
  run.must(await olive.locator("#new-password").waitFor().then(() => true, () => false), `the invite page asks for a password (${(await bodyText(olive)).slice(0, 160)})`);
  run.check(!new URL(olive.url()).hash, "the token is removed from the address bar once read");
  run.check((await olive.evaluate(() => document.querySelector('meta[name="referrer"]')?.content)) === "no-referrer", "the invite page sends no referrer");
  const join = olive.getByRole("button", { name: /Set password|Create account|Join|Continue/ }).first();
  await olive.fill("#new-password", "short");
  await olive.fill("#confirm-password", "short");
  await join.click();
  run.check(await until(async () => (await olive.locator("#new-password").getAttribute("aria-invalid")) === "true" && /at least 12/i.test(await bodyText(olive)), 4000), "passwords under 12 characters are refused");
  await olive.fill("#new-password", OLIVE.password);
  await olive.fill("#confirm-password", OLIVE.password);
  await run.shot(olive, "09b-accept");
  await join.click();
  run.check(await olive.waitForURL(/\/login\?welcome=1/).then(() => true, () => false), "accepting lands on the login page with a welcome notice");
  const replay = await run.page("replay");
  await replay.goto(inviteUrl);
  run.check(await until(async () => EXPIRED.test(await bodyText(replay)), 8000), "the invite link can't be used twice");
  await replay.context().close();

  await run.signInSlot();
  await olive.fill("#email", OLIVE.email);
  await olive.fill("#password", OLIVE.password);
  await olive.getByRole("button", { name: "Log in" }).click();
  run.check(await until(async () => new URL(olive.url()).pathname === `/env/${envId}`, 15_000), `operator lands on their only environment (${new URL(olive.url()).pathname})`);
  await olive.waitForLoadState("networkidle");
  run.check(!(await me(olive)).twoFactor.required, "2FA optional for the operator");
  const oEnvs = (await api(olive, "GET", "/environments")).body.environments.map((e) => e.name);
  run.check(oEnvs.length === 1 && oEnvs[0] === "local", `operator sees only "local" (${oEnvs.join(", ")})`);
  if (otherId) run.check((await api(olive, "GET", `/environments/${otherId}/containers`)).status === 403, "the other environment → 403");
  run.check((await api(olive, "GET", "/users")).status === 403, "an operator can't list users");

  // ===== Required for everyone, then for admins only again ----------------------------
  run.check(await require2fa("Everyone"), "Users: 2FA required for everyone");
  await olive.reload();
  run.check(await until(async () => BANNER.test(await bodyText(olive)), 8000), "the operator now gets the grace banner");
  await run.shot(olive, "10-everyone-operator");
  run.check(await require2fa("Admins only"), "back to admins only");
  await olive.reload();
  await olive.waitForLoadState("networkidle");
  run.check(!BANNER.test(await bodyText(olive)) && !(await me(olive)).twoFactor.required, "the operator's banner goes");

  // ===== After an upgrade from 0.7: one note for the admin, once -----------------------
  if (db) {
    run.dbWrite("insert into user_notices (user_id, notice, created_at) select id, '2fa_optional', ? from users where email = ?", Date.now(), ADMIN.email);
    await admin.reload();
    run.check(await until(async () => UPGRADE_NOTE.test(await bodyText(admin)), 8000), "upgraded install: the note about 2FA being optional");
    await run.shot(admin, "11-upgrade-note");
    await admin.getByRole("button", { name: "Dismiss the note about two-factor authentication" }).click();
    run.check(await until(async () => !UPGRADE_NOTE.test(await bodyText(admin)), 5000), "dismissing it removes it");
    await admin.reload();
    await admin.waitForLoadState("networkidle");
    run.check(!UPGRADE_NOTE.test(await bodyText(admin)), "it stays gone after a reload");
  }

  // ===== The admin: user page, effective permissions, sessions ---------------------------
  await admin.goto(`${base}/settings/users`);
  await admin.getByText(OLIVE.name).first().click();
  await admin.waitForURL(/\/settings\/users\/[^/]+$/);
  const oliveId = new URL(admin.url()).pathname.split("/").pop();
  const eff = admin.getByRole("region", { name: "Effective permissions" });
  await eff.waitFor();
  const effText = await eff.innerText();
  run.check(/local/.test(effText) && !/elsewhere/.test(effText) && /logs/.test(effText), "effective permissions: local only, with logs");
  run.check(await until(async () => /Chrome|Headless|Linux/i.test(await admin.getByRole("region", { name: "Sessions" }).innerText()), 5000), "Olive's session listed");
  await run.shot(admin, "12-user-page");

  // ===== Demoted while on the logs tab: the page follows without a reload --------------
  await olive.goto(`${base}/env/${envId}/containers/web?tab=logs`);
  await olive.getByRole("log", { name: "Container logs" }).waitFor();
  run.check(await until(async () => !/Connecting…/.test(await bodyText(olive)), 8000), "the operator's log stream connects");
  await olive.evaluate(() => { window.__noReload = true; });
  const tabs = () => olive.getByRole("tab").allInnerTexts();
  await olive.getByRole("button", { name: "Actions" }).click();
  run.check(!(await olive.getByRole("menuitem", { name: "Restart" }).isDisabled()), "before: Restart enabled");
  await olive.keyboard.press("Escape");
  await sleep(500);
  await pick(admin, "Grant 1 role", "Viewer");
  run.check(await until(async () => /Access updated/.test(await bodyText(admin)), 5000), "the admin changes Olive's role to viewer");
  run.check(await until(async () => !(await tabs()).includes("Logs"), 10_000), "the Logs tab goes without a reload");
  run.check((await olive.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")) === "true", "it falls back to Overview");
  run.check(await until(async () => /Your access changed/.test(await bodyText(olive)), 5000), "a toast explains the change");
  await olive.getByRole("button", { name: "Actions" }).click();
  run.check(await olive.getByRole("menuitem", { name: "Restart" }).isDisabled(), "after: Restart disabled");
  await olive.keyboard.press("Escape");
  run.check(await olive.evaluate(() => window.__noReload === true), "the page was not reloaded");
  await run.shot(olive, "13-demoted-live");
  run.check((await api(olive, "POST", `/environments/${envId}/containers/web/restart`)).status === 403, "the next action (restart) → 403");
  run.check((await api(olive, "GET", `/environments/${envId}/containers`)).status === 200, "still a viewer: listing containers works");
  const change = (await audit()).filter((r) => r.action === "users.grant_change").at(-1);
  const changeMeta = JSON.stringify(change?.metadata ?? {});
  run.check(change?.outcome === "success" && /"role":"operator"/.test(changeMeta) && /"role":"viewer"/.test(changeMeta), "audit: grant change with before and after");

  // ===== Sessions revoked while a stream is open: straight to log in ---------------------
  await pick(admin, "Grant 1 role", "Operator");
  await until(async () => /Access updated/.test(await bodyText(admin)), 5000);
  await olive.goto(`${base}/env/${envId}/containers/web?tab=logs`);
  await olive.getByRole("log", { name: "Container logs" }).waitFor();
  await until(async () => !/Connecting…/.test(await bodyText(olive)), 8000);
  run.check((await api(admin, "DELETE", `/users/${oliveId}/sessions`)).status === 200, "the admin revokes Olive's sessions");
  run.check(await until(async () => new URL(olive.url()).pathname === "/login", 10_000), "Olive lands on log in without a reload");
  await run.shot(olive, "14-session-revoked");

  const adminId = (await me(admin)).user.id;
  const beaId = (await api(admin, "GET", "/users")).body.users.find((u) => u.email === BEA.email)?.id;

  // ===== A second admin past the grace period: only enrolment is allowed ------------------
  if (db) {
    run.dbWrite("update users set two_factor_grace_until = ? where email = ?", Date.now() - 60_000, BEA.email);
    const bea = await run.signIn(BEA.email, { label: "bea" });
    run.check(await until(async () => /the grace period is over/i.test(await bodyText(bea)), 8000), "an admin past the grace period sees the enrol-only screen");
    run.check((await api(bea, "GET", "/environments")).status === 403, "an admin past the grace period: API → 403");
    await run.shot(bea, "15-blocked-admin");
  }

  // ===== Last-admin protection: demote Bea, then try to demote yourself ----------------
  if (beaId) {
    const bd = (await api(admin, "GET", `/users/${beaId}`)).body.user.grantsDetail[0];
    run.check((await api(admin, "PATCH", `/users/${beaId}/grants/${bd.id}`, { role: "viewer", environmentId: null })).status === 200, "the other admin demoted to viewer");
  }
  await admin.goto(`${base}/settings/users/${adminId}`);
  await pick(admin, "Grant 1 role", "Operator");
  run.check(await until(async () => /last.*admin|admin.*last/i.test(await bodyText(admin)), 5000), "demoting the last admin is refused");
  run.check((await me(admin)).roles.some((r) => r.role === "admin" && !r.environmentId), "still a global admin");

  // ===== Disable Olive: generic sign-in error, links revoked ------------------------------
  await admin.goto(`${base}/settings/users/${oliveId}`);
  await admin.waitForLoadState("networkidle");
  await admin.getByRole("button", { name: "Reset password link" }).click();
  const resetUrl = await admin.getByRole("textbox", { name: "One-time link" }).inputValue();
  run.check(/\/reset-password#/.test(resetUrl), "a reset-password link is created for Olive");
  await admin.getByRole("button", { name: "Done" }).click();
  await admin.getByRole("button", { name: "Disable" }).click();
  const confirm = admin.getByRole("dialog");
  await confirm.getByRole("textbox").fill(OLIVE.email);
  await confirm.getByRole("button", { name: "Disable user" }).click();
  run.check(await until(async () => /Disabled/.test(await bodyText(admin)), 5000), "Olive disabled");
  const wrong = await run.page("wrong-password");
  await signInPasswordOnly(wrong, OLIVE.email, "definitely-wrong-password");
  await wrong.locator("[data-slot=alert]").waitFor();
  const wrongMsg = await wrong.locator("[data-slot=alert]").innerText();
  const disabled = await run.page("disabled");
  await signInPasswordOnly(disabled, OLIVE.email, OLIVE.password);
  await disabled.locator("[data-slot=alert]").waitFor();
  const disabledMsg = await disabled.locator("[data-slot=alert]").innerText();
  run.check(disabledMsg === wrongMsg && !/disabled/i.test(disabledMsg), `a disabled account gets the wrong-password message ("${disabledMsg}")`);
  const reset = await run.page("reset");
  await reset.goto(resetUrl);
  run.check(await until(async () => EXPIRED.test(await bodyText(reset)), 8000), "disabling revoked Olive's unused reset link");
  const loginRow = (await audit()).filter((r) => r.action === "auth.login" && r.targetRef === oliveId).at(-1);
  run.check(loginRow && loginRow.outcome !== "success" && /account_disabled/.test(JSON.stringify(loginRow.metadata)), "the audit row records the real reason (account_disabled)");

  // ===== ⌘K: My account, Users ---------------------------------------------------------
  await palette(admin, "My account");
  await admin.keyboard.press("Enter");
  run.check(await admin.waitForURL(/\/settings\/account/).then(() => true, () => false), "⌘K: My account");
  run.check(/Two-factor authentication/.test(await bodyText(admin)) && /Sessions/.test(await bodyText(admin)), "account page: 2FA and sessions");
  await run.shot(admin, "16-account");
  await palette(admin, "Users");
  await admin.keyboard.press("Enter");
  run.check(await admin.waitForURL(/\/settings\/users$/).then(() => true, () => false), "⌘K: Users");
  await run.shot(admin, "17-users");

  // ---- The audit trail
  const rows = await audit();
  const actions = new Set(rows.map((r) => r.action));
  for (const a of ["account.2fa_setup", "account.2fa_enrol", "auth.2fa_verify", "users.invite", "users.invite_accept", "users.grant_change", "users.reset_link_create", "users.disable", "account.notice_dismiss"])
    run.check(actions.has(a), `audit: ${a}`);
  const required = rows.filter((r) => r.action === "settings.update" && r.outcome === "success").map((r) => r.metadata.changed["security.require_2fa"]);
  run.check(JSON.stringify(required) === JSON.stringify([{ from: "off", to: "admins" }, { from: "admins", to: "everyone" }, { from: "everyone", to: "admins" }]), "audit: each change of the 2FA requirement, before and after");
  run.check(!JSON.stringify(rows).includes(adminKey), "the audit log holds no TOTP key");
}
