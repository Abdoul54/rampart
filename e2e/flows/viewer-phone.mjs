// A viewer on a phone (390×844, touch). Every page a viewer can open fits, asks
// the API for nothing it refuses, and offers no action a viewer can't take; the
// pages that aren't theirs say so and lead somewhere. The rows open, the side
// panels fill the screen, and the menu holds only what a viewer can open.
//
// Needs a fresh stack (--token, --docker-host): it seeds the stack's own daemon.
import { layoutIssues, sleep, until } from "../lib.mjs";

const IMAGE = "nginx:1.27-alpine";
/** Words on a button or a menu entry that change something: none of them for a viewer (Re-evaluate only reads). */
const CHANGES = /^(Start|Stop|Restart|Kill|Remove|Delete|Deploy|Redeploy|Pull|Prune|Create|New|Add|Invite|Edit|Save|Accept|Reopen|Assign|Change policy|Scan|Rescan|Enable|Disable|Revoke|Import|Select|Bring down|Update)\b/i;

/** @param {import("../lib.mjs").Run} run */
export default async function viewerPhone(run) {
  const { base } = run;
  const ok = (promise) => promise.then(() => true, () => false);
  const admin = await run.setupAdmin();
  const api = (method, path, body) => run.api(admin, method, path, body);
  const envId = (await api("GET", "/environments")).body.environments[0].id;
  run.docker("run", "-d", "-q", "--name", "web", "-p", "8080:80", IMAGE);
  run.docker("run", "-d", "-q", "--name", "risky", "--privileged", IMAGE);
  run.docker("volume", "create", "data");
  run.docker("network", "create", "backend");
  const created = await api("POST", `/environments/${envId}/stacks`, { name: "shop", composeYaml: `services:\n  web:\n    image: ${IMAGE}\n` });
  run.must(created.status === 201, "stack created");
  run.must(await until(async () => (await api("POST", `/environments/${envId}/posture/evaluate`)).status === 200, 90_000, 3000), "posture evaluated");
  await run.addUser(admin, { name: "Vic Viewer", email: "vic@example.test", grants: [{ role: "viewer", environmentId: envId }] });

  const stackId = created.body.stack.id;
  const containerId = (await api("GET", `/environments/${envId}/containers`)).body.containers.find((c) => c.name === "web").id;
  const imageId = (await api("GET", `/environments/${envId}/images`)).body.images.find((i) => i.tags.includes(IMAGE)).id.replace(/^sha256:/, "");
  const networkId = (await api("GET", `/environments/${envId}/networks`)).body.networks.find((n) => n.name === "backend").id;

  const phone = await run.signIn("vic@example.test", {
    label: "vic",
    pageOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  });
  // Anything the API refuses, on any page: the page asked for something a viewer can't have.
  const refusals = [];
  phone.on("response", (r) => {
    if (r.status() >= 400 && new URL(r.url()).pathname.startsWith("/api/")) refusals.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
  });

  const env = `/env/${envId}`;
  const pages = [
    ["overview", env],
    ["containers", `${env}/containers`],
    ["container", `${env}/containers/${containerId}`],
    ["stacks", `${env}/stacks`],
    ["stack", `${env}/stacks/${stackId}`],
    ["images", `${env}/images`],
    ["image", `${env}/images/${imageId}`],
    ["volumes", `${env}/volumes`],
    ["volume", `${env}/volumes/data`],
    ["networks", `${env}/networks`],
    ["network", `${env}/networks/${networkId}`],
    ["posture", `${env}/posture`],
    ["vulnerabilities", `${env}/vulnerabilities`],
    ["vulnerability", `${env}/vulnerabilities/${imageId}`],
    ["account", "/settings/account"],
    // Not a viewer's: they say so, and lead somewhere.
    ["stack-new", `${env}/stacks/new`],
    ["audit", "/audit"],
    ["environments", "/settings/environments"],
    ["policies", "/settings/policies"],
    ["scanner", "/settings/scanner"],
    ["users", "/settings/users"],
    ["notifications", "/settings/notifications"],
    ["notification-new", "/settings/notifications/new"],
  ];

  const look = async (name) => {
    await phone.locator("main h1").first().waitFor({ timeout: 15_000 });
    await phone.waitForLoadState("networkidle").catch(() => {});
    await sleep(400);
    const issues = await phone.evaluate(layoutIssues, { touch: true });
    run.check(issues.length === 0, `${name}: fits${issues.length ? `\n         ${issues.slice(0, 40).join("\n         ")}` : ""}`);
    const actions = await phone.evaluate(() =>
      [...document.querySelectorAll("main button, main a[href], main [role=menuitem]")]
        .filter((el) => el.getBoundingClientRect().height > 1 && !el.closest("[aria-hidden=true], [role=tablist], [role=row]"))
        .map((el) => ({ text: (el.innerText || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " "), off: el.disabled || el.getAttribute("aria-disabled") === "true" })),
    );
    const offered = actions.filter((b) => CHANGES.test(b.text)).map((b) => `${b.text}${b.off ? " (off)" : ""}`);
    run.check(offered.length === 0, `${name}: offers nothing a viewer can't do${offered.length ? ` (${offered.join(", ")})` : ""}`);
    await run.shot(phone, name);
  };

  for (const [name, path] of pages) {
    refusals.length = 0;
    await phone.goto(`${base}${path}`);
    await look(name);
    run.check(refusals.length === 0, `${name}: the API refuses nothing the page asks for${refusals.length ? ` (${[...new Set(refusals)].join(", ")})` : ""}`);
    // Somewhere to go, on every page.
    const ways = await phone.locator("main a[href]:visible, main button:visible").count();
    run.check(ways > 0, `${name}: has a way on`);
  }

  // Every tab of the detail pages ----------------------------------------------------------
  for (const [name, path] of [
    ["container", `${env}/containers/${containerId}`],
    ["stack", `${env}/stacks/${stackId}`],
    ["image", `${env}/images/${imageId}`],
  ]) {
    await phone.goto(`${base}${path}`);
    await phone.locator("main h1").first().waitFor();
    await phone.waitForLoadState("networkidle").catch(() => {});
    const tabs = await phone.getByRole("tab").allInnerTexts();
    for (const tab of tabs) {
      refusals.length = 0;
      const t = phone.getByRole("tab", { name: tab.trim(), exact: false }).first();
      if (await t.isDisabled()) continue;
      await t.tap();
      await look(`${name}, ${tab.trim().toLowerCase().replace(/\s+/g, " ")}`);
      run.check(refusals.length === 0, `${name}, ${tab.trim()}: nothing refused${refusals.length ? ` (${[...new Set(refusals)].join(", ")})` : ""}`);
    }
  }

  // Side panels fill the screen ----------------------------------------------------------------
  await phone.goto(`${base}${env}/posture`);
  await phone.locator("main [role=row]").filter({ hasText: "Privileged" }).first().tap();
  const sheet = phone.locator("[data-slot=sheet-content]");
  await sheet.waitFor();
  await until(async () => (await sheet.locator("[role=status]").count()) === 0, 10_000, 100);
  await sleep(400);
  const box = await sheet.boundingBox();
  run.check(Boolean(box && box.x >= -0.5 && box.width >= 389.5), `a finding fills the screen (${JSON.stringify(box)})`);
  const buttons = (await sheet.getByRole("button").allInnerTexts()).map((t) => t.trim()).filter((t) => CHANGES.test(t));
  run.check(buttons.length === 0, `and offers a viewer no action${buttons.length ? ` (${buttons.join(", ")})` : ""}`);
  await run.shot(phone, "finding");
  await phone.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });

  // The menu holds only what a viewer can open ----------------------------------------------------
  await phone.getByRole("button", { name: "Open navigation" }).tap();
  const menu = phone.getByRole("dialog", { name: "Navigation" });
  await menu.waitFor();
  const hrefs = await menu.getByRole("navigation").getByRole("link").evaluateAll((links) => links.map((a) => a.getAttribute("href")));
  await run.shot(phone, "menu");
  run.check(hrefs.length > 5 && !hrefs.some((h) => /\/audit|\/settings\/(users|notifications)/.test(h)), `the menu has no page a viewer can't use (${hrefs.map((h) => h.replace(env, "")).join(" ")})`);
  await phone.keyboard.press("Escape");
  run.check(await ok(menu.waitFor({ state: "hidden", timeout: 3000 })), "and closes");
}
