// Narrow screens: on a phone (390×844) and a tablet held upright (768×1024),
// both touch, every page fits. Nothing is cut off at the panel's edge and the
// page never scrolls sideways (wide lists scroll inside their own box), header
// items don't overlap, and every control and row is at least 44px. On the
// phone the sidebar is a sheet: the menu button opens it, focus stays inside,
// Escape closes it and gives focus back, following a link closes it, and the
// Activity island is a pill at the bottom of the screen, under the bar of a
// select mode. Lists are checked with rows selected too, keep their essential
// columns on the phone (no sideways swipe), a tapped row opens its detail, and
// sheets take the whole screen. The critical chip in the header is clean.
// Needs a fresh stack (--token, --docker-host).
import { sleep, until } from "../lib.mjs";

const IMAGE = "nginx:1.27-alpine";
/**
 * A deploy that lasts ~15 s whatever is cached: `compose up` waits for `warmup`
 * to turn healthy before it starts `web` (depends_on: service_healthy), and
 * warmup only does after its sleep. The Activity pill checks need a job running
 * long enough to reload the page, open the panel and read it.
 */
const SLOW_STACK = `services:
  warmup:
    image: ${IMAGE}
    command: ["sh", "-c", "sleep 15 && touch /tmp/ready && exec sleep 3600"]
    healthcheck:
      test: ["CMD", "test", "-f", "/tmp/ready"]
      interval: 1s
      retries: 60
  web:
    image: ${IMAGE}
    depends_on:
      warmup:
        condition: service_healthy
`;

/**
 * What's wrong with the page as laid out now: content cut off at the main
 * panel's edge (not inside a scrolling or truncating box), the page scrolling
 * sideways, header items overlapping, and (touch) targets under 44px.
 */
function audit({ touch }) {
  const issues = [];
  const main = document.querySelector("main");
  if (!main) return ["no main panel"];
  const mr = main.getBoundingClientRect();
  const hidden = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) return true;
    const cs = getComputedStyle(el);
    return cs.visibility === "hidden" || Boolean(el.closest("[aria-hidden=true], [inert], .sr-only"));
  };
  const label = (el) =>
    `<${el.tagName.toLowerCase()}${el.getAttribute("role") ? ` role=${el.getAttribute("role")}` : ""}> "${(el.getAttribute("aria-label") || el.innerText || "").trim().replace(/\s+/g, " ").slice(0, 40)}"`;

  const doc = document.documentElement;
  if (doc.scrollWidth > innerWidth + 1) issues.push(`the page scrolls sideways (${doc.scrollWidth}px wide in ${innerWidth}px)`);

  // Cut off: past the panel's right edge with nothing between it and the panel that scrolls or clips on purpose.
  const insideBox = (el) => {
    for (let a = el.parentElement; a && a !== main; a = a.parentElement) if (getComputedStyle(a).overflowX !== "visible") return true;
    return false;
  };
  const outside = (r) => r.right > mr.right + 1 || r.left < mr.left - 1 || r.top < mr.top - 1;
  const cut = [...main.querySelectorAll("*")].filter((el) => !hidden(el) && outside(el.getBoundingClientRect()) && !insideBox(el));
  const cutSet = new Set(cut);
  for (const el of cut) {
    if (cutSet.has(el.parentElement)) continue;
    const r = el.getBoundingClientRect();
    issues.push(`cut off at the panel's edge: ${label(el)} (${Math.round(r.left)}..${Math.round(r.right)} × ${Math.round(r.top)}, panel ${Math.round(mr.left)}..${Math.round(mr.right)} × ${Math.round(mr.top)})`);
  }

  // Overlap in the header: text and controls side by side must not cover each other.
  const header = main.querySelector("header");
  if (header) {
    const items = [...header.querySelectorAll("a, button, h1, input, [role=combobox], span, kbd")].filter(
      (el) => !hidden(el) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) || (el.matches("a, button, input, [role=combobox]") && !hidden(el)),
    );
    for (let i = 0; i < items.length; i++)
      for (let j = i + 1; j < items.length; j++) {
        const [a, b] = [items[i], items[j]];
        if (a.contains(b) || b.contains(a)) continue;
        const [r, s] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
        const w = Math.min(r.right, s.right) - Math.max(r.left, s.left);
        const h = Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top);
        if (w > 1 && h > 1) issues.push(`overlap in the header: ${label(a)} and ${label(b)}`);
      }
  }

  if (touch) {
    const targets = main.querySelectorAll(
      "a[href], button, input:not([type=hidden]), textarea, select, [role=combobox], [role=tab], [role=switch], a[role=row], [role=row][tabindex]",
    );
    // Floating UI (the Activity pill) may sit over the page: not a covered target.
    // (and in development, Next's own indicator).
    const floating = (el) => Boolean(el?.closest("[data-floating], nextjs-portal"));
    for (const el of targets) {
      if (hidden(el)) continue;
      // A link inside a sentence is part of the text (WCAG 2.5.8's inline exception).
      if (getComputedStyle(el).display === "inline") {
        let block = el.parentElement;
        while (block && getComputedStyle(block).display === "inline") block = block.parentElement;
        if (block && block.innerText.trim().length > el.innerText.trim().length) continue;
      }
      const r = el.getBoundingClientRect();
      // The tap area: the box, or the invisible area a small link or button gets on touch (globals.css).
      const after = getComputedStyle(el, "::after");
      const tall = after.content !== "none" && after.position === "absolute";
      const w = Math.max(r.width, tall ? parseFloat(after.width) || 0 : 0);
      const h = Math.max(r.height, tall ? parseFloat(after.height) || 0 : 0);
      const iconOnly = !el.innerText.trim() && !el.matches("input, textarea, select");
      if (h < 43.5 || (iconOnly && w < 43.5)) {
        issues.push(`small target: ${label(el)} ${Math.round(w)}×${Math.round(h)}`);
        continue;
      }
      // Can a finger actually land on it? Probe near the top and bottom of the tap area
      // (catches an area clipped by a scrolling box, or covered by something else).
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      for (const y of [cy - h / 2 + 3, cy + h / 2 - 3]) {
        if (cx < 0 || cx > innerWidth || y < mr.top || y > innerHeight) continue;
        const hit = document.elementFromPoint(cx, y);
        if (!hit || el.contains(hit) || hit.contains(el) || floating(hit)) continue;
        // The probe can land on a neighbour's own tap area, as long as this target is a full 44px on its own.
        if (r.height >= 43.5) continue;
        issues.push(`tap area cut: ${label(el)} at y=${Math.round(y)} lands on ${label(hit)}`);
        break;
      }
    }
  }
  return [...new Set(issues)];
}

/** @param {import("../lib.mjs").Run} run */
export default async function viewport(run) {
  const admin = await run.setupAdmin();
  const { base } = run;
  const api = (method, path, body) => run.api(admin, method, path, body);
  const envId = (await api("GET", "/environments")).body.environments[0].id;

  // Something on every page: containers (one privileged, for a critical), a stack, a volume, a network.
  run.docker("run", "-d", "-q", "--name", "web", "-p", "8080:80", IMAGE);
  run.docker("run", "-d", "-q", "--name", "a-container-with-a-rather-long-name-for-a-phone", IMAGE);
  run.docker("run", "-d", "-q", "--name", "risky", "--privileged", IMAGE);
  run.docker("volume", "create", "data");
  run.docker("network", "create", "backend");
  const created = await api("POST", `/environments/${envId}/stacks`, { name: "shop", composeYaml: SLOW_STACK });
  run.must(created.status === 201, "stack created");
  const stackId = created.body.stack.id;
  const userId = await run.addUser(admin, { name: "Viewer", email: "viewer@example.test", grants: [{ role: "viewer", environmentId: null }] });
  run.check(
    await until(async () => (await api("POST", `/environments/${envId}/posture/evaluate`)).status === 200, 90_000, 3000),
    "posture evaluated",
  );

  // Detail pages, found through their lists' API.
  const containerId = (await api("GET", `/environments/${envId}/containers`)).body.containers.find((c) => c.name === "web").id;
  const image = (await api("GET", `/environments/${envId}/images`)).body.images.find((i) => i.tags.includes(IMAGE));
  const imageId = image.id.replace(/^sha256:/, "");
  const networkId = (await api("GET", `/environments/${envId}/networks`)).body.networks.find((n) => n.name === "backend").id;

  const env = `/env/${envId}`;
  const pages = [
    ["overview", env],
    ["containers", `${env}/containers`],
    ["container", `${env}/containers/${containerId}`],
    ["stacks", `${env}/stacks`],
    ["stack", `${env}/stacks/${stackId}`],
    ["stack-new", `${env}/stacks/new`],
    ["images", `${env}/images`],
    ["image", `${env}/images/${imageId}`],
    ["volumes", `${env}/volumes`],
    ["volume", `${env}/volumes/data`],
    ["networks", `${env}/networks`],
    ["network", `${env}/networks/${networkId}`],
    ["posture", `${env}/posture`],
    ["vulnerabilities", `${env}/vulnerabilities`],
    ["vulnerability", `${env}/vulnerabilities/${imageId}`],
    ["audit", "/audit"],
    ["account", "/settings/account"],
    ["environments", "/settings/environments"],
    ["policies", "/settings/policies"],
    ["scanner", "/settings/scanner"],
    ["users", "/settings/users"],
    ["user", `/settings/users/${userId}`],
    ["notifications", "/settings/notifications"],
    ["notification-new", "/settings/notifications/new"],
  ];

  const SELECTABLE = new Set(["containers", "images", "volumes", "networks", "posture", "users"]);

  const cookies = await admin.context().cookies();
  const open = async (width, height) => {
    const ctx = await run.browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, reducedMotion: "reduce" });
    await ctx.addCookies(cookies);
    const page = await ctx.newPage();
    page.on("pageerror", (e) => run.consoleErrors.push(`${width}px: ${e.message}`));
    return page;
  };

  for (const [width, height] of [
    [390, 844],
    [768, 1024],
  ]) {
    const page = await open(width, height);
    // Some 40 page loads in a row, faster than anyone browses: over the API's 30
    // sockets a minute the app would say it's reconnecting. Its presence socket
    // isn't what this looks at, so it opens here without reaching the API.
    await page.routeWebSocket(/\/ws\/presence$/, () => {});
    for (const [name, path] of pages) {
      await page.goto(`${base}${path}`);
      await page.locator("main header h1").first().waitFor({ timeout: 15_000 });
      // Let queries fill in and skeletons give way.
      await page.waitForLoadState("networkidle").catch(() => {});
      await sleep(400);
      const issues = await page.evaluate(audit, { touch: true });
      run.check(issues.length === 0, `${width}px ${name}: fits${issues.length ? `\n         ${issues.slice(0, 60).join("\n         ")}` : ""}`);
      if (width === 390) {
        // Lists keep their essential columns on a phone: the main information needs no sideways swipe.
        const wide = await page.evaluate(() =>
          [...document.querySelectorAll("main [role=grid]")]
            .filter((g) => g.getBoundingClientRect().height > 0)
            .map((g) => ({ label: g.getAttribute("aria-label"), over: g.scrollWidth - g.clientWidth }))
            .filter((g) => g.over > 1),
        );
        if (await page.locator("main [role=grid]").count())
          run.check(wide.length === 0, `390px ${name}: the list fits without a sideways swipe${wide.length ? ` (${JSON.stringify(wide)})` : ""}`);
      }
      await run.shot(page, `${width}-${name}`);
      // With rows selected: the checkboxes, and the bar of actions over the list.
      if (!SELECTABLE.has(name)) continue;
      const select = page.getByRole("button", { name: "Select", exact: true });
      if (await select.isVisible()) await select.tap();
      await page.getByRole("grid").getByRole("checkbox").nth(1).tap();
      await page.getByRole("toolbar", { name: "Actions for the selected rows" }).waitFor({ timeout: 5000 });
      // The button just pressed springs back, and the bar fades in: measure them at rest.
      await sleep(400);
      const selecting = await page.evaluate(audit, { touch: true });
      run.check(selecting.length === 0, `${width}px ${name}, selecting: fits${selecting.length ? `\n         ${selecting.slice(0, 60).join("\n         ")}` : ""}`);
      await run.shot(page, `${width}-${name}-selecting`);
    }
    await page.context().close();
  }

  // The phone's sheet --------------------------------------------------------------------
  const phone = await open(390, 844);
  await phone.goto(`${base}${env}/containers`);
  const menu = phone.getByRole("button", { name: "Open navigation" });
  await menu.waitFor();
  run.check(!(await phone.getByRole("navigation", { name: "Main" }).isVisible()), "phone: the sidebar is out of the way");
  const mainBox = await phone.locator("main").boundingBox();
  run.check(mainBox?.x === 0 && mainBox.width === 390, `phone: the main panel is full width (${JSON.stringify(mainBox)})`);
  await menu.click();
  const sheet = phone.getByRole("dialog", { name: "Navigation" });
  await sheet.waitFor();
  run.check(await sheet.getByRole("navigation", { name: "Main" }).isVisible(), "sheet: the navigation opens from the menu button");
  run.check((await sheet.boundingBox())?.x === 0, "sheet: from the left edge");
  await sleep(300);
  await run.shot(phone, "390-sheet");
  let escaped = null;
  for (let i = 0; i < 40 && !escaped; i++) {
    await phone.keyboard.press(i % 3 === 2 ? "Shift+Tab" : "Tab");
    escaped = await sheet.evaluate((d) => {
      const a = document.activeElement;
      return d.contains(a) ? null : `${a?.tagName} ${a?.getAttribute("aria-label") ?? a?.textContent?.slice(0, 40) ?? ""}`;
    });
  }
  run.check(!escaped, `sheet: Tab stays inside it${escaped ? ` (focus reached ${escaped})` : ""}`);
  await phone.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });
  run.check(await menu.evaluate((b) => b === document.activeElement), "sheet: Escape closes it and focus returns to the menu button");
  await menu.click();
  await sheet.getByRole("link", { name: "Images", exact: true }).click();
  await phone.waitForURL(/\/images$/);
  await sheet.waitFor({ state: "hidden" });
  run.check(true, "sheet: following a link closes it");
  await menu.click();
  await sheet.getByRole("link", { name: "Images", exact: true }).click();
  run.check(await until(async () => !(await sheet.isVisible()), 3000, 100), "sheet: a link to the page already open closes it too");

  // On a phone, tapping a row opens its detail (the list shows only the essentials) -----
  const tapOpens = async (path, rowName, expect, what) => {
    await phone.goto(`${base}${path}`);
    const row = phone.locator("main [role=row]").filter({ hasText: rowName }).first();
    await row.waitFor();
    await row.tap();
    run.check(await until(async () => expect.test(new URL(phone.url()).pathname), 10_000, 100), `phone: tapping a row opens ${what}`);
  };
  await tapOpens(`${env}/containers`, "a-container-with-a-rather-long-name", /\/containers\/[0-9a-f]{12,}$/, "the container");
  await tapOpens(`${env}/stacks`, "shop", /\/stacks\/[^/]+$/, "the stack");
  await tapOpens(`${env}/volumes`, "data", /\/volumes\/data$/, "the volume");
  /** A sheet opened from a row: on screen, nothing wider than it. */
  const sheetFits = async (what, shot) => {
    const dialog = phone.getByRole("dialog").last();
    await dialog.waitFor();
    // Its content, not its skeleton.
    await until(async () => (await dialog.locator("[role=status]").count()) === 0, 10_000, 100);
    await sleep(400);
    const box = await dialog.boundingBox();
    const over = await dialog.evaluate((d) => d.scrollWidth - d.clientWidth);
    run.check(Boolean(box && box.x >= -0.5 && box.width >= 389.5 && box.x + box.width <= 390.5 && over <= 1), `phone: ${what} takes the whole screen (${JSON.stringify(box)}, ${over}px over)`);
    await run.shot(phone, shot);
    await phone.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  };
  await phone.goto(`${base}${env}/posture`);
  const findingRow = phone.locator("main [role=row]").filter({ hasText: "Privileged" }).first();
  await findingRow.tap();
  await sheetFits("the finding sheet", "390-finding-sheet");
  await phone.goto(`${base}/audit`);
  await phone.locator("main [role=row][tabindex]").first().tap();
  await sheetFits("the audit entry", "390-audit-entry");

  // The critical chip: labelled, clear of the title, a 44px target ------------------------
  await phone.goto(`${base}${env}/containers`);
  const chip = phone.locator("header").getByRole("link", { name: /^Open findings/ }).filter({ hasText: "critical" });
  await chip.waitFor();
  const [chipBox, titleBox] = [await chip.boundingBox(), await phone.locator("header h1").boundingBox()];
  run.check(Boolean(chipBox && titleBox && chipBox.x >= titleBox.x + titleBox.width), "chip: after the title, not over it");
  run.check(Boolean(chipBox && chipBox.x + chipBox.width <= 390 && chipBox.height >= 44), `chip: on screen, 44px tall (${JSON.stringify(chipBox)})`);

  // The Activity island on a phone: a pill at the bottom, opens into its panel -----------
  const counts = (await api("POST", `/environments/${envId}/stacks/${stackId}/check`)).body.result.gate.counts;
  const dep = await api("POST", `/environments/${envId}/stacks/${stackId}/deploy`, { acknowledgedFindings: counts.blocking + counts.warning });
  run.must(dep.status === 202, "stack deploy started");
  // Started through the API, not this page: an idle page only polls stacks every 20 s,
  // so load it again to see the job at once (then it polls every 2 s while it runs).
  await phone.reload();
  const pill = phone.getByRole("button", { name: /^Activity: / });
  run.check(await until(() => pill.isVisible(), 30_000, 200), "island: a pill on the phone while a job runs");
  const pillBox = await pill.boundingBox();
  run.check(Boolean(pillBox && pillBox.y + pillBox.height <= 844 && pillBox.y > 700 && pillBox.height >= 44), `island: at the bottom of the screen, 44px (${JSON.stringify(pillBox)})`);
  await run.shot(phone, "390-island");
  // The bar of a select mode sits above the pill, not under it.
  await phone.getByRole("button", { name: "Select", exact: true }).tap();
  const barBox = await phone.getByRole("toolbar", { name: "Actions for the selected rows" }).boundingBox();
  const over = (await pill.isVisible()) ? await pill.boundingBox() : null;
  run.check(Boolean(barBox && (!over || barBox.y + barBox.height <= over.y)), `island: the select mode's bar sits above it (${Math.round((barBox?.y ?? 0) + (barBox?.height ?? 0))} ≤ ${Math.round(over?.y ?? 0)})`);
  await run.shot(phone, "390-island-selecting");
  await phone.getByRole("toolbar", { name: "Actions for the selected rows" }).getByRole("button", { name: "Done" }).tap();
  await pill.click();
  const panel = phone.getByRole("region", { name: "Activity" });
  run.check(await until(() => panel.isVisible(), 3000, 100), "island: opens into its panel");
  const panelBox = await panel.boundingBox();
  run.check(Boolean(panelBox && panelBox.x >= 0 && panelBox.x + panelBox.width <= 390), "island: the panel fits the screen");
  await sleep(300);
  await run.shot(phone, "390-island-open");
  await phone.keyboard.press("Escape");
}
