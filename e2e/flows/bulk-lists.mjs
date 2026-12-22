// Acting on several rows in the other lists: removing volumes, networks and
// images (what is in use is left alone, with the reason), accepting the risk of
// several findings with one reason, disabling several users (never your own
// account), and a viewer, who can't act and so has nothing to select. Then a
// phone: a select mode, with the actions in a bar at the bottom.
//
// Needs a fresh stack (--token, --docker-host): it seeds the stack's own daemon.
import { bulkHelpers, until } from "../lib.mjs";

const IMAGE = "alpine:3.22";
// Stops at once: PID 1 ignores SIGTERM unless it says what to do with it.
const LOOP = ["sh", "-c", "trap 'exit 0' TERM; while true; do sleep 0.2; done"];

/** @param {import("../lib.mjs").Run} run */
export default async function bulkLists(run) {
  const { base } = run;
  const ok = (promise) => promise.then(() => true, () => false);
  const { box, selected, bar, dialog, listed, toast, same } = bulkHelpers;

  run.docker("pull", "-q", IMAGE);
  for (const n of ["precious", "other"]) run.docker("run", "-d", "--name", n, IMAGE, ...LOOP);
  const admin = await run.setupAdmin();
  const envId = (await run.api(admin, "GET", "/environments")).body.environments[0].id;
  const env = `${base}/env/${envId}`;

  // Volumes, networks and images ---------------------------------------------------------
  for (const v of ["data-1", "data-2", "data-used"]) run.docker("volume", "create", v);
  for (const n of ["net-1", "net-2"]) run.docker("network", "create", n);
  run.docker("run", "-d", "--name", "holder", "-v", "data-used:/data", IMAGE, ...LOOP);
  for (const t of ["throwaway:1", "throwaway:2"]) run.docker("tag", IMAGE, t);
  await admin.goto(`${env}/volumes`);
  await admin.getByLabel("Search volumes").fill("data-");
  await admin.getByRole("checkbox", { name: "Select all" }).click();
  await bar(admin).getByRole("button", { name: "Remove…" }).click();
  run.check(same(await listed(admin, "Left alone"), ["data-used Used by 1 container"]), "volumes: one in use is left alone");
  run.check((await dialog(admin).getByRole("checkbox", { name: /^Force/ }).count()) === 0, "volumes: no Force where it changes nothing");
  await dialog(admin).getByRole("textbox").fill("remove");
  await dialog(admin).getByRole("button", { name: "Remove 2 volumes" }).click();
  run.check(await ok(toast(admin, "Removed 2 volumes").waitFor({ timeout: 20_000 })), "volumes: the two unused are removed");
  run.check(await until(async () => (await box(admin, "data-1").count()) === 0 && (await box(admin, "data-used").count()) === 1, 8000, 200), "volumes: the list follows without a reload");

  await admin.goto(`${env}/networks`);
  await box(admin, "net-1").click();
  await box(admin, "bridge").click();
  await bar(admin).getByRole("button", { name: "Remove…" }).click();
  run.check(same(await listed(admin, "Left alone"), ["bridge Built into Docker"]), "networks: a built-in one is left alone");
  await dialog(admin).getByRole("textbox").fill("remove");
  await dialog(admin).getByRole("button", { name: "Remove 1 network" }).click();
  run.check(await ok(toast(admin, "Removed 1 network").waitFor({ timeout: 20_000 })), "networks: removed");

  await admin.goto(`${env}/images`);
  await admin.getByRole("grid", { name: "Images" }).getByRole("checkbox").nth(1).waitFor();
  await admin.getByRole("checkbox", { name: "Select all" }).click();
  await bar(admin).getByRole("button", { name: "Remove…" }).click();
  run.check((await listed(admin, "Left alone")).some((t) => t.endsWith("Used by a running container")), "images: one in use is left alone");
  run.check(
    (await dialog(admin).getByText("Nothing to remove", { exact: true }).isVisible()) && (await dialog(admin).getByRole("textbox").count()) === 0,
    "images: nothing to remove, nothing to confirm",
  );
  await run.shot(admin, "08-images-nothing");
  await dialog(admin).getByRole("button", { name: "Close" }).last().click();

  // Findings: one reason for several --------------------------------------------------------
  run.must(
    await until(async () => (await run.api(admin, "POST", `/environments/${envId}/posture/evaluate`)).status === 200, 60_000, 3000),
    "posture evaluated",
  );
  await admin.goto(`${env}/posture`);
  const findings = admin.getByRole("grid", { name: "Findings" });
  await findings.getByRole("checkbox").nth(3).waitFor({ timeout: 15_000 });
  await findings.getByRole("checkbox").nth(1).click();
  await findings.getByRole("checkbox").nth(3).click({ modifiers: ["Shift"] });
  await bar(admin).getByRole("button", { name: "Accept risk…" }).click();
  run.check((await listed(admin, "Will be accepted")).length === 3, "findings: the dialog names all three");
  await dialog(admin).getByLabel("Reason").fill("short");
  await dialog(admin).getByRole("button", { name: "Accept 3 findings" }).click();
  run.check(await dialog(admin).getByText("at least 10 characters").isVisible(), "findings: a reason is needed");
  await dialog(admin).getByLabel("Reason").fill("Throwaway containers on a test host, removed every night");
  await run.shot(admin, "09-accept");
  await dialog(admin).getByRole("button", { name: "Accept 3 findings" }).click();
  run.check(await ok(toast(admin, "Accepted the risk of 3 findings").waitFor({ timeout: 10_000 })), "findings: accepted");
  const accepted = (await run.api(admin, "GET", `/environments/${envId}/posture/findings?status=accepted`)).body.findings;
  run.check(accepted.length === 3, `findings: three are accepted in Rampart (${accepted.length})`);

  // Users -------------------------------------------------------------------------------------
  for (const n of ["ann", "ben"]) await run.addUser(admin, { name: `${n} Example`, email: `${n}@example.test`, grants: [{ role: "viewer", environmentId: envId }] });
  await run.addUser(admin, { name: "Vic Viewer", email: "viewer@example.test", grants: [{ role: "viewer", environmentId: envId }] });
  const viewer = await run.signIn("viewer@example.test", { label: "viewer" });
  await admin.goto(`${base}/settings/users`);
  for (const e of ["ann@example.test", "ben@example.test", "admin@example.test"]) await box(admin, e).click();
  await bar(admin).getByRole("button", { name: "Disable…" }).click();
  run.check(same(await listed(admin, "Left alone"), ["admin@example.test Your own account"]), "users: your own account is left alone");
  await dialog(admin).getByRole("textbox").fill("disable");
  await run.shot(admin, "10-disable");
  await dialog(admin).getByRole("button", { name: "Disable 2 users" }).click();
  run.check(await ok(toast(admin, "Disabled 2 users").waitFor({ timeout: 10_000 })), "users: disabled");
  const users = (await run.api(admin, "GET", "/users")).body.users;
  run.check(same(users.filter((u) => u.status === "disabled").map((u) => u.email).sort(), ["ann@example.test", "ben@example.test"]), "users: only those two");
  await admin.getByRole("link", { name: "Vic Viewer" }).click();
  run.check(await ok(admin.waitForURL(/\/settings\/users\/[^/]+$/)), "users: the name is still a link to the user");

  // A viewer can't act, so there is nothing to select.
  await viewer.goto(`${env}/containers`);
  await viewer.getByText("precious").first().waitFor();
  run.check((await viewer.getByRole("checkbox").count()) === 0, "viewer: no checkboxes");
  await viewer.keyboard.press("Control+a");
  await viewer.keyboard.press("x");
  run.check((await bar(viewer).count()) === 0, "viewer: nor by keyboard");
  const refused = await run.api(viewer, "POST", `/environments/${envId}/bulk/containers/stop`, { items: [{ id: "0".repeat(64), name: "other" }] });
  run.check(refused.status === 403, `viewer: the API refuses it too (${refused.status})`);

  // A phone: a select mode, the actions at the bottom -------------------------------------------
  const phone = await phonePage(run, admin);
  await phone.goto(`${env}/containers`);
  await phone.getByText("precious").first().waitFor();
  run.check(!(await box(phone, "precious").isVisible()), "phone: no checkboxes until asked");
  await phone.getByRole("button", { name: "Select", exact: true }).tap();
  run.check(await bar(phone).isVisible(), "phone: Select opens the select mode, with the bar");
  run.check(await bar(phone).getByRole("button", { name: "Stop" }).isDisabled(), "phone: nothing picked, nothing to press");
  await phone.getByText("precious").first().tap();
  await phone.getByText("holder").first().tap();
  run.check(same(await selected(phone), ["holder", "precious"]), "phone: a tap on a row picks it, it doesn't open");
  const fits = await phone.evaluate(() => {
    const el = document.querySelector("[role=toolbar][aria-label='Actions for the selected rows']");
    const r = el.getBoundingClientRect();
    const small = [...el.querySelectorAll("button")].filter((b) => b.offsetParent && b.getBoundingClientRect().height < 43.5).map((b) => b.innerText);
    return { inside: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, bottom: innerHeight - r.bottom < 40, sideways: document.documentElement.scrollWidth > innerWidth, small };
  });
  run.check(fits.inside && fits.bottom && !fits.sideways && fits.small.length === 0, `phone: the bar fits at the bottom, 44px buttons (${JSON.stringify(fits)})`);
  await run.shot(phone, "11-phone");
  await bar(phone).getByRole("button", { name: "Stop" }).tap();
  await dialog(phone).getByRole("button", { name: "Stop 2 containers" }).waitFor();
  await run.shot(phone, "12-phone-confirm");
  await dialog(phone).getByRole("button", { name: "Stop 2 containers" }).tap();
  run.check(await ok(toast(phone, "Stopped 2 containers").waitFor({ timeout: 30_000 })), "phone: stopped");
  run.check((await bar(phone).count()) === 0 && !(await box(phone, "precious").isVisible()), "phone: the select mode is over once it started");
  await phone.getByRole("button", { name: "Select", exact: true }).tap();
  await bar(phone).getByRole("button", { name: "Select all" }).tap();
  run.check((await selected(phone)).length === 3, `phone: Select all (${(await selected(phone)).join(", ")})`);
  await bar(phone).getByRole("button", { name: "Done" }).tap();
  run.check((await bar(phone).count()) === 0, "phone: Done leaves");
}

/** The admin's session on a phone (390×844, touch). */
async function phonePage(run, page) {
  const ctx = await run.browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    ignoreHTTPSErrors: true,
    reducedMotion: "reduce",
    storageState: await page.context().storageState(),
  });
  const phone = await ctx.newPage();
  phone.on("console", (m) => m.type() === "error" && run.consoleErrors.push(`phone: ${m.text()}`));
  phone.on("pageerror", (e) => run.consoleErrors.push(`phone: ${e.message}`));
  return phone;
}
