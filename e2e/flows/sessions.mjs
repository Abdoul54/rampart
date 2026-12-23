// A session that ends sends its open pages to log in, even pages with no
// stream open (only the presence socket): an admin revoking the user's
// sessions or one session, the reset-password CLI, and the account being
// disabled. A session that is merely replaced (2FA on or off swaps it) keeps
// the page where it is: users-2fa covers that. "Replaced" is only accepted
// when the API reports a valid session for the same user: another user's
// session in the same browser still sends the page to log in.
// Two people sharing a browser: with two tabs on the login page, someone can
// sign in on the second while the first is in use. The first tab goes away by
// itself, and never acts as the second person, however quick the click.
// Needs a fresh stack (--token, --docker-host, --data-dir for the CLI step).
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PASSWORD, until } from "../lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SAM = { name: "Sam Viewer", email: "sam@example.test" };

/** @param {import("../lib.mjs").Run} run */
export default async function sessions(run) {
  const admin = await run.setupAdmin();
  const { base } = run;
  const api = (method, path, body) => run.api(admin, method, path, body);
  const envId = (await api("GET", "/environments")).body.environments[0].id;
  const samId = await run.addUser(admin, { ...SAM, grants: [{ role: "viewer", environmentId: null }] });
  let password = PASSWORD;

  /** Sam signed in on a page with no stream: only the presence socket is open. */
  const openSam = async (label) => {
    const page = await run.signIn(SAM.email, { password, label });
    await page.goto(`${base}/env/${envId}/volumes`);
    await page.getByRole("heading", { name: "Volumes" }).waitFor();
    return page;
  };
  const toLogin = (page, ms) => until(async () => new URL(page.url()).pathname === "/login", ms, 250);

  // (a) An admin revokes all of Sam's sessions -------------------------------------------
  let sam = await openSam("sam-a");
  run.check((await api("DELETE", `/users/${samId}/sessions`)).status === 200, "revoke all: the admin revokes Sam's sessions");
  run.check(await toLogin(sam, 10_000), "revoke all: Sam's open page goes to log in");
  await sam.context().close();

  // (a') …or just the one session -------------------------------------------------------
  sam = await openSam("sam-a1");
  const list = (await api("GET", `/users/${samId}/sessions`)).body.sessions;
  run.must(list.length === 1, `one session for Sam (${list.length})`);
  run.check((await api("DELETE", `/users/${samId}/sessions/${list[0].id}`)).status === 200, "revoke one: the admin revokes that session");
  run.check(await toLogin(sam, 10_000), "revoke one: Sam's open page goes to log in");
  await sam.context().close();

  // (b) The reset-password CLI, from another process: the API notices at its next socket check (30 s)
  sam = await openSam("sam-b");
  run.must(Boolean(run.opts.dataDir), "the CLI step needs --data-dir (e2e/.stack/env has it)");
  const next = `${PASSWORD}-reset`;
  const cli = execFile("pnpm", ["--silent", "--filter", "@rampart/api", "reset-password", SAM.email], {
    cwd: root,
    env: { ...process.env, RAMPART_DATA_DIR: run.opts.dataDir, NODE_ENV: "development" },
  });
  cli.stdin.end(`${next}\n${next}\n`);
  const code = await new Promise((resolve) => cli.on("exit", resolve));
  run.must(code === 0, `the CLI reset Sam's password (exit ${code})`);
  password = next;
  run.check(await toLogin(sam, 40_000), "CLI reset: Sam's open page goes to log in");
  await sam.context().close();

  // (c) The account is disabled ------------------------------------------------------------
  sam = await openSam("sam-c");
  run.check((await api("POST", `/users/${samId}/disable`, { confirm: SAM.email })).status === 200, "disable: the admin disables Sam");
  run.check(await toLogin(sam, 10_000), "disable: Sam's open page goes to log in");
  await sam.context().close();
  run.check((await api("POST", `/users/${samId}/enable`)).status === 200, "Sam enabled again");

  // (d) Sam's session ends while this browser now holds the admin's: not "replaced" ------
  sam = await openSam("sam-d");
  const adminCookies = await admin.context().cookies();
  await sam.context().addCookies(adminCookies);
  run.check((await api("DELETE", `/users/${samId}/sessions`)).status === 200, "other user: Sam's sessions revoked");
  run.check(
    await until(async () => new URL(sam.url()).pathname !== `/env/${envId}/volumes`, 10_000, 250),
    `other user: Sam's page doesn't carry on as Sam (${new URL(sam.url()).pathname})`,
  );
  run.check(!(await sam.getByText(SAM.name).count()), "other user: Sam's name is gone from the page");
  await run.shot(sam, "01-other-user");
  await sam.context().close();

  // (e) Two tabs on the login page: Olga signs in on one, then the admin on the other ------
  await run.addUser(admin, { name: "Olga Operator", email: "olga@example.test", grants: [{ role: "operator", environmentId: null }] });
  run.docker("run", "-d", "--name", "shared", "nginx:1.27-alpine");
  const started = () => run.docker("inspect", "--format", "{{.State.StartedAt}}", "shared").trim();
  const before = started();
  const fill = async (page, email) => {
    await run.signInSlot();
    await page.fill("#email", email);
    await page.fill("#password", PASSWORD);
    await page.getByRole("button", { name: "Log in" }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20_000 });
  };
  const adminEmail = (await api("GET", "/me")).body.user.email;
  for (const deaf of [false, true]) {
    const olga = await run.page(deaf ? "olga-deaf" : "olga");
    // Without the other tab's word, only the API can tell.
    if (deaf) await olga.addInitScript(() => delete window.BroadcastChannel);
    const second = await olga.context().newPage();
    for (const page of [olga, second]) {
      await page.goto(`${base}/login`);
      await page.locator("#email").waitFor();
    }
    await fill(olga, "olga@example.test");
    await olga.goto(`${base}/env/${envId}/containers`);
    await olga.waitForLoadState("networkidle");
    await olga.getByRole("button", { name: "Actions for shared" }).click();
    const restart = olga.getByRole("menuitem", { name: /^Restart/ });
    await restart.waitFor();
    await fill(second, adminEmail);
    if (deaf) await restart.click({ timeout: 3000 }).catch(() => {});
    const what = deaf ? "a click in the first tab" : "the first tab, not touched again";
    run.check(await until(async () => !(await olga.getByText("Olga Operator").count()), 5000, 100), `another sign-in: ${what}: Olga's page is gone`);
    if (deaf) {
      run.check(started() === before, "another sign-in: the container wasn't restarted");
      const rows = (await api("GET", "/audit?limit=100")).body;
      const restarts = Object.values(rows).find(Array.isArray).filter((r) => r.action === "containers.restart");
      run.check(restarts.every((r) => r.outcome !== "success"), `another sign-in: nothing done under the admin's name (${restarts.length} restarts in the audit log)`);
      await run.shot(olga, "02-other-sign-in");
    }
    await olga.context().close();
  }
}
