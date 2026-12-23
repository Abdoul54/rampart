// The connection to the API, as the pages see it. Someone who browses fast
// (40 pages in a minute) never sees "Reconnecting to Rampart", and neither does
// a tab whose presence socket is refused while the API is fine (too many tabs).
// In a real outage the actions that change the host are off and say why, one
// pressed anyway is answered in the strip and never by an error toast, and
// everything comes back on its own.
//
// Needs a fresh stack (--token, --docker-host): it seeds the stack's own daemon.
import { sleep, until } from "../lib.mjs";

const IMAGE = "alpine:3.22";
const LOOP = ["sh", "-c", "trap 'exit 0' TERM; while true; do sleep 0.2; done"];
const LOADS = 40;

/** @param {import("../lib.mjs").Run} run */
export default async function connection(run) {
  const { base } = run;
  const ok = (promise) => promise.then(() => true, () => false);
  run.docker("pull", "-q", IMAGE);
  run.docker("run", "-d", "--name", "web-1", IMAGE, ...LOOP);
  const admin = await run.setupAdmin();
  const envId = (await run.api(admin, "GET", "/environments")).body.environments[0].id;
  const env = `${base}/env/${envId}`;

  // Every time the strip shows, on any page this context loads, and every presence socket refused.
  let strips = 0;
  let refused = 0;
  let opened = 0;
  let presenceUrl = "";
  await admin.exposeFunction("__stripSeen", () => {
    strips += 1;
  });
  await admin.addInitScript(() => {
    let seen = false;
    const look = () => {
      const now = document.body?.innerText.includes("Reconnecting to Rampart") ?? false;
      if (now && !seen) window.__stripSeen();
      seen = now;
    };
    setInterval(look, 100);
  });
  admin.on("websocket", (ws) => {
    if (!new URL(ws.url()).pathname.endsWith("/ws/presence")) return; // its query says who the page is for
    opened += 1;
    presenceUrl = ws.url();
    ws.on("socketerror", (e) => {
      // Left before it opened: the browser's doing, not the API's.
      if (/\b4\d\d\b/.test(e)) refused += 1;
    });
  });

  // Browsing fast -----------------------------------------------------------------------
  const pages = ["", "/containers", "/stacks", "/images", "/volumes", "/networks", "/posture", "/vulnerabilities"];
  for (const p of pages) await admin.goto(`${env}${p}`); // compiled once: `next dev` builds a page on its first visit
  strips = refused = opened = 0;
  const from = Date.now();
  for (let i = 0; i < LOADS; i++) {
    await admin.goto(`${env}${pages[i % pages.length]}`);
    await admin.locator("main header h1").first().waitFor();
    // Its socket was asked for before we leave.
    await until(async () => opened > i, 2000, 20);
  }
  const took = Date.now() - from;
  await sleep(3000); // a refused socket would show the strip a second later
  run.check(took < 60_000, `${LOADS} pages in under a minute (${(took / 1000).toFixed(1)} s, ${opened} presence sockets)`);
  run.check(refused === 0, `none of their presence sockets is refused (${refused})`);
  run.check(strips === 0, `"Reconnecting to Rampart" never shows (${strips} times)`);
  await run.shot(admin, "01-after-40-pages");

  // A refused socket isn't an outage ------------------------------------------------------
  await admin.goto("about:blank"); // gives its own place up, so the others can take every one
  const tabs = await admin.context().newPage();
  await tabs.goto(`${base}/settings/account`);
  const held = await tabs.evaluate(async (url) => {
    window.held = [];
    const open = () =>
      new Promise((resolve) => {
        const socket = new WebSocket(url);
        socket.onopen = () => resolve(window.held.push(socket) > 0);
        socket.onerror = () => resolve(false);
      });
    // Full once refused twice, a second apart: the API may still be letting go of a page that left.
    for (let refusals = 0; refusals < 2 && window.held.length < 40; ) {
      if (await open()) continue;
      refusals += 1;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return window.held.length;
  }, presenceUrl); // the page's own: in dev the API has its own port
  strips = refused = 0;
  await admin.goto(`${env}/containers`);
  await admin.getByText("web-1").first().waitFor();
  await sleep(4000);
  run.check(refused > 0, `with ${held} tabs open, one more has its socket refused`);
  run.check(strips === 0, `and doesn't take it for an outage (${strips} times)`);
  const row = admin.getByRole("row").filter({ hasText: "web-1" });
  run.docker("stop", "web-1");
  run.check(await until(async () => (await row.innerText()).includes("Exited"), 15_000, 200), "and its list still follows Docker");
  run.docker("start", "web-1");
  await tabs.close();

  // An outage ------------------------------------------------------------------------------
  await admin.goto(`${env}/containers`);
  await until(async () => (await row.innerText()).includes("Running"), 15_000, 200);
  await sleep(1500);
  const strip = admin.getByRole("status").filter({ hasText: "Reconnecting to Rampart" });
  const errorToasts = () => admin.locator("[data-slot=toast]").count();
  await admin.context().setOffline(true);
  run.check(await ok(strip.waitFor({ timeout: 10_000 })), "offline: the strip says it's reconnecting");
  await row.getByRole("button", { name: "Actions for web-1" }).click();
  const menu = admin.getByRole("menu");
  run.check(await ok(menu.getByText("Rampart is reconnecting").first().waitFor({ timeout: 3000 })), "the row's menu says why its actions are off");
  for (const name of ["Stop", "Restart", "Kill", "Remove"]) {
    const item = menu.getByRole("menuitem", { name: new RegExp(`^${name}`) });
    run.check((await item.getAttribute("aria-disabled")) === "true" || (await item.getAttribute("data-disabled")) !== null, `${name} is off`);
  }
  await run.shot(admin, "02-outage-menu");
  await admin.keyboard.press("Escape");

  // Something that isn't a host change, pressed anyway: said in the strip, no toast.
  await admin.context().setOffline(false);
  await strip.waitFor({ state: "hidden", timeout: 20_000 });
  await admin.goto(`${env}/posture`);
  const again = admin.getByRole("button", { name: /Re-evaluate/ });
  await again.waitFor();
  await sleep(1500);
  await admin.context().setOffline(true);
  await strip.waitFor({ timeout: 10_000 });
  if (await again.isEnabled()) {
    await again.click();
    run.check(await ok(admin.getByRole("status").getByText(/wasn't sent/).waitFor({ timeout: 3000 })), "an action pressed anyway: the strip says it wasn't sent");
  } else run.check(true, "Re-evaluate is off too");
  await sleep(1000);
  run.check((await errorToasts()) === 0, `no error toast (${await errorToasts()})`);
  await run.shot(admin, "03-outage-pressed");
  await admin.context().setOffline(false);
  run.check(await ok(strip.waitFor({ state: "hidden", timeout: 20_000 })), "back online: the strip goes away by itself");
  await again.click();
  run.check(await ok(admin.locator("[data-slot=toast]").filter({ hasText: /re-evaluated/i }).waitFor({ timeout: 15_000 })), "and the same action goes through");
}
