// The keyboard and screen readers. Whatever has the focus can be seen: list
// rows, links, ⌘K's selected entry. j/k move the focus itself, so a screen
// reader reads the row. Names in lists are links (Tab reaches them, Ctrl+click
// opens a tab). B jumps from the rows to the bar of actions and Escape goes
// back, never while typing. Closing a dialog or a side panel gives the focus
// back to what opened it. Kill asks first and says what is lost.
//
// Needs a fresh stack (--token, --docker-host): it seeds the stack's own daemon.
import { bulkHelpers, palette, sleep, until } from "../lib.mjs";

const IMAGE = "alpine:3.22";
const LOOP = ["sh", "-c", "trap 'exit 0' TERM; while true; do sleep 0.2; done"];
const PANEL = [11, 15, 21];

/**
 * The focused element (or `sel`) and how its indicator stands out: the best
 * contrast of its outline or ring against the main panel. A change of
 * background alone doesn't count as visible below 3:1 either.
 */
const indicator = (page, sel) =>
  page.evaluate(
    ([sel, panel]) => {
      const el = sel ? document.querySelector(sel) : document.activeElement;
      if (!el || el === document.body) return { what: "nothing", contrast: 0 };
      const cs = getComputedStyle(el);
      const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
      const over = (colour) => {
        ctx.fillStyle = `rgb(${panel.join(",")})`;
        ctx.fillRect(0, 0, 1, 1);
        ctx.fillStyle = colour;
        ctx.fillRect(0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
      };
      const lum = (c) => {
        const [r, g, b] = c.map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
      const colours = [];
      if (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 1) colours.push(cs.outlineColor);
      // Tailwind stacks shadows: a ring has a spread and no blur.
      for (const s of cs.boxShadow.split(/,(?![^(]*\))/)) {
        const m = /^\s*((?:rgb|oklab|oklch|color|lab)[^)]*\))\s+0px 0px 0px ([\d.]+)px/.exec(s);
        if (m && parseFloat(m[2]) >= 1) colours.push(m[1]);
      }
      colours.push(cs.backgroundColor);
      const contrast = Math.max(...colours.map((c) => ratio(over(c), panel)));
      return { what: `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") ?? el.innerText ?? "").trim().replace(/\s+/g, " ").slice(0, 50)}"`, contrast: Math.round(contrast * 100) / 100 };
    },
    [sel, PANEL],
  );

/** @param {import("../lib.mjs").Run} run */
export default async function keyboard(run) {
  const { base } = run;
  const ok = (promise) => promise.then(() => true, () => false);
  const { box, selected, bar } = bulkHelpers;
  run.docker("pull", "-q", IMAGE);
  for (const n of ["web-1", "web-2", "web-3"]) run.docker("run", "-d", "--name", n, IMAGE, ...LOOP);
  run.docker("run", "-d", "--name", "risky", "--privileged", IMAGE, ...LOOP);
  run.docker("volume", "create", "data");
  run.docker("network", "create", "backend");
  const admin = await run.setupAdmin();
  const api = (method, path, body) => run.api(admin, method, path, body);
  const envId = (await api("GET", "/environments")).body.environments[0].id;
  const env = `${base}/env/${envId}`;
  run.must(await until(async () => (await api("POST", `/environments/${envId}/posture/evaluate`)).status === 200, 60_000, 3000), "posture evaluated");
  const created = await api("POST", `/environments/${envId}/stacks`, { name: "shop", composeYaml: `services:\n  web:\n    image: ${IMAGE}\n    command: ["sleep", "3600"]\n    privileged: true\n` });
  run.must(created.status === 201, "stack created");
  const stack = `${env}/stacks/${created.body.stack.id}`;
  const risky = run.docker("inspect", "--format", "{{.Id}}", "risky").trim();
  const focused = () => admin.evaluate(() => (document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.innerText ?? "").trim().replace(/\s+/g, " "));
  const role = () => admin.evaluate(() => document.activeElement?.getAttribute("role") ?? document.activeElement?.tagName.toLowerCase());
  const seen = async (what, sel) => {
    await sleep(200); // rings fade in, with reduced motion too
    const i = await indicator(admin, sel);
    return run.check(i.contrast >= 3, `focus is visible on ${what}: ${i.contrast}:1 (${i.what})`);
  };

  // j/k move the focus, B goes to the actions, Escape comes back ---------------------------
  await admin.goto(`${env}/containers`);
  await box(admin, "web-1").waitFor();
  await admin.mouse.move(5, 5);
  await admin.waitForLoadState("networkidle");
  await admin.keyboard.press("j");
  run.check((await role()) === "row" && (await focused()).includes("web-1"), `j puts the focus on the next row (${await role()}: ${await focused()})`);
  await seen("a row of a list");
  await admin.keyboard.press("x");
  await admin.keyboard.press("j");
  await admin.keyboard.press("x");
  const status = admin.getByRole("status").filter({ hasText: "selected" });
  run.check(await ok(status.getByText("2 of 4 containers selected. Press B for actions.").waitFor({ state: "attached", timeout: 3000 })), `the count is announced (${(await status.allInnerTexts()).join(" | ")})`);
  await admin.keyboard.press("b");
  run.check((await focused()) === "Start" && (await admin.evaluate(() => Boolean(document.activeElement?.closest("[role=toolbar]")))), `B jumps to the first action (${await focused()})`);
  await seen("the first action");
  await run.shot(admin, "01-b");
  await admin.keyboard.press("Escape");
  run.check((await selected(admin)).join() === "web-1,web-2" && (await role()) === "row" && (await focused()).includes("web-2"), `Escape goes back to the row, still selected (${await focused()}; ${(await selected(admin)).join(", ")})`);
  await admin.keyboard.press("Escape");
  run.check((await selected(admin)).length === 0, "a second Escape lets go of the selection");
  await admin.keyboard.press("b");
  run.check((await role()) === "row", "B with nothing selected does nothing");
  await box(admin, "web-1").click();
  const search = admin.getByLabel("Search containers");
  await search.fill("we");
  await search.press("b");
  run.check((await search.inputValue()) === "web" && (await admin.evaluate(() => document.activeElement?.tagName)) === "INPUT", "typing a b in the search writes a b");
  await search.fill("");
  run.check(await admin.getByText(/to select, b for actions/).isVisible(), "B is listed with the other shortcuts");
  await admin.keyboard.press("Tab");
  await admin.getByRole("row").filter({ hasText: "web-1" }).click({ button: "middle", position: { x: 500, y: 10 } }).catch(() => {});

  // Names are links ------------------------------------------------------------------------
  const lists = [
    ["containers", "/containers", "web-1", /\/containers\/[0-9a-f]{12,}$/],
    ["images", "/images", IMAGE, /\/images\/[0-9a-f]{12,}$/],
    ["volumes", "/volumes", "data", /\/volumes\/data$/],
    ["networks", "/networks", "backend", /\/networks\/[0-9a-f]{12,}$/],
    ["vulnerabilities", "/vulnerabilities?show=all", IMAGE, /\/vulnerabilities\/[0-9a-f]{12,}$/],
  ];
  for (const [what, path, name, expected] of lists) {
    await admin.goto(`${env}${path}`);
    const link = admin.getByRole("grid").getByRole("link", { name, exact: true });
    if (!run.check(await ok(link.waitFor({ timeout: 10_000 })), `${what}: the name is a link`)) continue;
    await admin.waitForLoadState("networkidle");
    const tab = admin.context().waitForEvent("page", { timeout: 10_000 }).catch(() => null);
    await link.click({ modifiers: ["ControlOrMeta"] });
    const opened = await tab;
    run.check(Boolean(opened) && !expected.test(new URL(admin.url()).pathname), `${what}: Ctrl+click opens a tab and stays here`);
    if (opened) {
      await opened.waitForURL(expected, { timeout: 15_000 }).catch(() => {});
      run.check(expected.test(new URL(opened.url()).pathname), `${what}: on the right page (${new URL(opened.url()).pathname})`);
      await opened.close();
    }
    await link.focus();
    await admin.keyboard.press("Enter");
    run.check(await ok(admin.waitForURL((u) => expected.test(u.pathname), { timeout: 15_000 })), `${what}: Enter on the link opens it`);
  }
  await admin.goto(`${env}/posture`);
  const finding = admin.getByRole("grid").getByRole("link", { name: /Privileged/ }).first();
  if (run.check(await ok(finding.waitFor({ timeout: 10_000 })), "posture: the finding's title is a link")) {
    run.check(/\?finding=/.test((await finding.getAttribute("href")) ?? ""), "posture: to the finding itself");
    await finding.focus();
    await admin.keyboard.press("Enter");
    run.check(await ok(admin.getByRole("dialog").getByText("What it means").waitFor({ timeout: 10_000 })), "posture: Enter opens its panel");
    await admin.keyboard.press("Escape");
    await admin.getByRole("dialog").waitFor({ state: "hidden" });
    await sleep(300);
    run.check(/Privileged/i.test(await focused()), `posture: closing the panel gives the focus back to the row (${await focused()})`);
  }

  // Every row and link the keyboard reaches can be seen --------------------------------------
  const tabTo = async (locator, what) => {
    if (!(await ok(locator.first().waitFor({ timeout: 10_000 })))) return run.check(false, `${what}: not on the page`);
    // As the Tab key does it: the browser shows the focus only for the keyboard.
    await locator.first().focus();
    for (const key of ["Shift+Tab", "Tab"]) {
      await admin.keyboard.press(key);
      // At a dialog's edge Tab lands on a marker first, which passes the focus on a frame later.
      await admin.waitForFunction(() => !document.activeElement?.closest("[data-base-ui-focus-guard]"));
    }
    return seen(what);
  };
  await admin.goto(`${base}/audit`);
  await tabTo(admin.locator("main [role=row][tabindex='0']"), "an audit row");
  await admin.goto(`${env}/stacks`);
  await tabTo(admin.locator("main a[role=row]"), "a stack's row");
  await admin.goto(env);
  await tabTo(admin.getByRole("list").filter({ hasText: "RP-" }).getByRole("button"), "a finding on the overview");
  await tabTo(admin.locator("section[aria-labelledby=checklist-heading] li a"), "a step of the checklist");
  await admin.goto(`${stack}?tab=editor`);
  await admin.getByRole("button", { name: "Check compose" }).click();
  await admin.locator("[role=dialog]:focus-within").waitFor(); // the dialog takes the focus first
  await tabTo(admin.getByRole("dialog").getByRole("list", { name: "Compose findings" }).getByRole("button"), "a compose finding");
  await admin.keyboard.press("Escape");
  await palette(admin, "volumes");
  await admin.locator("[cmdk-item][data-selected=true]").waitFor();
  await seen("⌘K's selected entry", "[cmdk-item][data-selected=true]");
  await admin.keyboard.press("Escape");
  await admin.goto(`${env}/containers`);
  await admin.getByRole("button", { name: "Actions for web-1" }).focus();
  await admin.keyboard.press("Enter");
  await admin.getByRole("menu").waitFor();
  await admin.keyboard.press("ArrowDown");
  await seen("a menu's entry");
  await admin.keyboard.press("Escape");

  // Kill asks, without typing --------------------------------------------------------------
  await admin.getByRole("button", { name: "Actions for web-3" }).click();
  await admin.getByRole("menuitem", { name: /^Kill/ }).click();
  const kill = admin.getByRole("dialog").filter({ hasText: "Kill web-3?" });
  if (run.check(await ok(kill.waitFor({ timeout: 3000 })), "Kill asks first")) {
    run.check(/unsaved|not written|lost/i.test(await kill.innerText()), "and says what is lost");
    run.check((await kill.getByRole("textbox").count()) === 0, "with nothing to type");
    await run.shot(admin, "02-kill");
    await kill.getByRole("button", { name: "Cancel" }).click();
    await kill.waitFor({ state: "hidden" });
    await sleep(300);
    run.check(run.docker("ps", "--format", "{{.Names}}").split("\n").includes("web-3"), "Cancel leaves it running");
    run.check((await focused()) === "Actions for web-3", `and gives the focus back to its button (${await focused()})`);
    await admin.getByRole("button", { name: "Actions for web-3" }).click();
    await admin.getByRole("menuitem", { name: /^Kill/ }).click();
    await kill.getByRole("button", { name: "Kill container" }).click();
    run.check(await until(async () => !run.docker("ps", "--format", "{{.Names}}").split("\n").includes("web-3"), 10_000, 200), "confirming kills it");
  }

  // Closing a dialog gives the focus back ----------------------------------------------------
  const givesBack = async (url, opener, what, { menu, close = "Escape" } = {}) => {
    await admin.goto(url);
    const button = typeof opener === "function" ? opener() : admin.getByRole("main").getByRole("button", { name: opener, exact: typeof opener === "string" }).first();
    if (!(await ok(button.waitFor({ timeout: 10_000 })))) return run.check(false, `${what}: "${opener}" isn't there`);
    await admin.waitForLoadState("networkidle");
    await button.focus();
    await admin.keyboard.press("Enter");
    if (menu) {
      await admin.getByRole("menuitem", { name: menu }).focus();
      await admin.keyboard.press("Enter");
    }
    const dialog = admin.locator("[data-slot=dialog-content], [data-slot=sheet-content]").last();
    if (!(await ok(dialog.waitFor({ timeout: 10_000 })))) return run.check(false, `${what}: no dialog`);
    await sleep(300);
    await admin.keyboard.press(close);
    await dialog.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
    await sleep(300);
    return run.check(await button.evaluate((el) => el === document.activeElement), `${what}: closing it gives the focus back (now on "${await focused()}")`);
  };
  const volume = `${env}/volumes`;
  await givesBack(`${env}/images`, /^Pull image/, "Pull image");
  await givesBack(volume, "Prune…", "Prune volumes");
  await givesBack(`${volume}/data`, "Remove…", "Remove a volume");
  await givesBack(`${stack}?tab=editor`, "Check compose", "Check compose");
  await givesBack(`${base}/settings/users`, /^Invite/, "Invite user");
  await givesBack(`${base}/settings/policies`, "New policy", "New policy");
  await givesBack(`${base}/settings/policies`, /^Import/, "Import a policy");
  await givesBack(env, "How is this calculated?", "How the score is calculated");
  await givesBack(`${env}/containers/${risky}?tab=findings`, () => admin.getByRole("list", { name: "Findings" }).getByRole("button").first(), "a finding on a container");
  await givesBack(`${base}/audit`, () => admin.locator("main [role=row][tabindex='0']").first(), "an audit entry");
  await givesBack(`${env}/containers`, () => admin.getByRole("button", { name: "Actions for web-1" }), "Remove a container (from the row's menu)", { menu: /^Remove/ });
  await givesBack(stack, () => admin.getByRole("main").getByRole("button", { name: /More|Actions/ }).first(), "Delete a stack (from its menu)", { menu: /^Delete/ });

  // Unless it has gone on: ⌘K right after a dialog, which is still fading out ----------------
  await admin.goto(`${env}/stacks/new`);
  await admin.waitForLoadState("networkidle");
  await admin.addStyleTag({ content: "[role=alertdialog][data-closed] { transition: opacity 1s linear !important; }" });
  await admin.getByLabel("Name").fill("half-typed");
  await admin.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Containers", exact: true }).click();
  // Not by its name: a dialog that is closing is hidden from screen readers.
  const question = admin.locator("[role=alertdialog]");
  await question.waitFor();
  await sleep(300); // all there: a fade turned round halfway is a short one
  await admin.keyboard.press("Escape");
  await admin.keyboard.press("Control+k");
  const typing = admin.getByRole("dialog", { name: "Command palette" }).getByRole("combobox");
  await admin.locator("[role=dialog] [cmdk-input]:focus").waitFor();
  const overlapped = (await question.count()) > 0;
  await admin.keyboard.type("vol", { delay: 20 });
  await question.waitFor({ state: "detached" });
  await admin.keyboard.type("umes", { delay: 20 });
  run.check(overlapped && (await typing.inputValue()) === "volumes", `⌘K keeps the focus while a dialog before it goes away (typed "${await typing.inputValue()}"${overlapped ? "" : ", but they never overlapped"})`);
  await admin.keyboard.press("Escape");
  await typing.waitFor({ state: "detached" });
  await sleep(300);
  run.check((await focused()) === "Containers", `and closing ⌘K gives it back to the link both came from (now on "${await focused()}")`);
}
