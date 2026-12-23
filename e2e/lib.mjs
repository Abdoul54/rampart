// Shared helpers for the browser e2e flows (see README.md).
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { chromium } from "playwright-core";

export const PASSWORD = "correct-horse-battery-staple-42";
export const ADMIN = { name: "E2E Admin", email: "admin@example.test", password: PASSWORD };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until `fn` resolves truthy (errors count as false). */
export async function until(fn, ms = 10_000, every = 300) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn().catch(() => false)) return true;
    await sleep(every);
  }
  return false;
}

/**
 * One run of a flow: the browser, its options, checks and screenshots.
 * opts: baseUrl, token, out, dockerHost, dataDir, chromium (executable), headed.
 */
export class Run {
  constructor(opts) {
    this.opts = opts;
    this.base = opts.baseUrl.replace(/\/$/, "");
    this.results = [];
    this.consoleErrors = [];
    this.signIns = { count: 0, last: 0 };
    mkdirSync(opts.out, { recursive: true });
  }

  async start() {
    this.browser = await chromium.launch({
      headless: !this.opts.headed,
      ...(this.opts.chromium ? { executablePath: this.opts.chromium } : {}),
    });
    return this;
  }

  async close() {
    await this.browser?.close();
  }

  /** Record a check; failures don't stop the flow (the summary does). */
  check(ok, what) {
    this.results.push([Boolean(ok), what]);
    console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
    return Boolean(ok);
  }

  /** A check the rest of the flow depends on: stop here when it fails. */
  must(ok, what) {
    if (!this.check(ok, what)) throw new Error(`stopped: ${what}`);
  }

  summary() {
    const failed = this.results.filter(([ok]) => !ok);
    // 4xx responses are what the negative checks expect; 5xx and script errors are not.
    const errors = this.consoleErrors.filter((e) => !/status of 4\d\d|ERR_ABORTED|WebSocket/.test(e));
    if (errors.length) console.log(`  console errors:\n    ${errors.slice(0, 12).join("\n    ")}`);
    console.log(`${failed.length ? "FAILED" : "PASSED"}: ${this.results.length - failed.length}/${this.results.length} checks`);
    return failed.length === 0;
  }

  /**
   * A page in its own browser context. Flows run with reduced motion, so
   * transitions can't race the assertions (they test behaviour, not motion).
   * `motion: true` turns animations back on, `videoDir` records the page
   * (the motion-tour flow). Anything else is Playwright's own (viewport, hasTouch…).
   */
  async page(label = "page", { motion = false, videoDir = null, ...context } = {}) {
    const ctx = await this.browser.newContext({
      viewport: { width: 1360, height: 900 },
      ignoreHTTPSErrors: true,
      reducedMotion: motion ? "no-preference" : "reduce",
      ...(videoDir ? { recordVideo: { dir: videoDir, size: { width: 1360, height: 900 } } } : {}),
      ...context,
    });
    const page = await ctx.newPage();
    // With the address: "Failed to load resource" alone doesn't say which.
    page.on("console", (m) => m.type() === "error" && this.consoleErrors.push(`${label}: ${m.text()}${/^Failed to load/.test(m.text()) ? ` ${m.location().url}` : ""}`));
    page.on("pageerror", (e) => this.consoleErrors.push(`${label}: ${e.message}`));
    return page;
  }

  /** Screenshot every open page (when a flow stops on an error). */
  async shootAll(prefix) {
    let i = 0;
    for (const ctx of this.browser?.contexts() ?? []) for (const page of ctx.pages()) await this.shot(page, `${prefix}-${++i}`);
  }

  shot(page, name) {
    return page.screenshot({ path: join(this.opts.out, `${name}.png`), caret: "initial" });
  }

  /** JSON API call with the page's cookies (same origin as the UI). */
  async api(page, method, path, body) {
    const res = await page.request.fetch(`${this.base}/api${path}`, {
      method,
      headers: { origin: this.base, "content-type": "application/json" },
      ...(body === undefined ? {} : { data: body }),
    });
    return { status: res.status(), body: await res.json().catch(() => null) };
  }

  /** Create the first admin with the setup token (UI), signed in. */
  async setupAdmin() {
    if (!this.opts.token) throw new Error("--token is required: the setup token printed by the API (e2e/stack.sh up shows it)");
    const page = await this.page("admin");
    await page.goto(`${this.base}/setup#token=${this.opts.token}`);
    await page.waitForURL(/\/setup$/, { timeout: 30_000 });
    await page.fill("#name", ADMIN.name);
    await page.fill("#email", ADMIN.email);
    await page.fill("#password", ADMIN.password);
    await page.fill("#confirm", ADMIN.password);
    await this.signInSlot(); // setup signs the admin in
    await page.getByRole("button", { name: "Create admin account" }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/setup") && !u.pathname.startsWith("/login"), { timeout: 30_000 });
    await page.waitForLoadState("networkidle");
    return page;
  }

  /**
   * Call before each password sign-in. The API allows 5 per IP (Better Auth's
   * /sign-in/email rule), and its counter only resets after 60 s without one,
   * so the sixth in a row waits for that quiet minute.
   */
  async signInSlot() {
    const s = this.signIns;
    if (Date.now() - s.last > 61_000) s.count = 0;
    if (s.count >= 5) {
      console.log("  ..   waiting out the sign-in rate limit (60 s)");
      await sleep(61_000 - (Date.now() - s.last));
      s.count = 0;
    }
    s.count++;
    s.last = Date.now();
  }

  /** Sign in through the login page (and the code step, with a TOTP key). */
  async signIn(email, { password = PASSWORD, totpKey = null, label = email, pageOptions = {} } = {}) {
    const page = await this.page(label, pageOptions);
    await this.signInSlot();
    await page.goto(`${this.base}/login`);
    await page.fill("#email", email);
    await page.fill("#password", password);
    await page.getByRole("button", { name: "Log in" }).click();
    if (totpKey) {
      await page.waitForURL(/\/login\/two-factor/);
      await page.fill("#code", totp(totpKey));
      await page.getByRole("button", { name: "Verify" }).click();
    }
    await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20_000 });
    await page.waitForLoadState("networkidle");
    return page;
  }

  /** Invite a user through the API and accept the link: returns their id. */
  async addUser(adminPage, { name, email, grants, password = PASSWORD }) {
    const inv = await this.api(adminPage, "POST", "/users", { name, email, grants });
    if (inv.status !== 201) throw new Error(`invite ${email}: ${inv.status} ${JSON.stringify(inv.body)}`);
    const token = inv.body.link.path.split("#")[1];
    const accepted = await this.api(adminPage, "POST", "/links/accept", { token, password });
    if (accepted.status !== 200) throw new Error(`accept ${email}: ${accepted.status} ${JSON.stringify(accepted.body)}`);
    return inv.body.user.id;
  }

  /** The audit log, oldest first (admin page). */
  async audit(adminPage) {
    const rows = [];
    let cursor = null;
    for (let i = 0; i < 50; i++) {
      const { body } = await this.api(adminPage, "GET", `/audit?limit=100${cursor ? `&cursor=${cursor}` : ""}`);
      rows.push(...(body?.entries ?? []));
      cursor = body?.nextCursor;
      if (!cursor) break;
    }
    return rows.reverse();
  }

  /** docker CLI against the stack's daemon (never the host's). */
  docker(...args) {
    if (!this.opts.dockerHost) throw new Error("--docker-host is required for this flow (e2e/stack.sh up sets it)");
    return execFileSync("docker", ["-H", this.opts.dockerHost, ...args], { encoding: "utf8" }).trim();
  }

  /** Read-only access to the stack's SQLite database, or null without --data-dir. */
  db() {
    if (!this.opts.dataDir) return null;
    if (!this._db) {
      const require = createRequire(new URL("../packages/db/package.json", import.meta.url));
      const Database = require("better-sqlite3");
      this._db = new Database(join(this.opts.dataDir, "rampart.db"), { readonly: true, fileMustExist: true });
    }
    return this._db;
  }

  /** One write to the stack's database (test set-up the UI can't do, e.g. ageing a grace period). */
  dbWrite(sql, ...params) {
    if (!this.opts.dataDir) throw new Error("--data-dir is required for this step");
    const require = createRequire(new URL("../packages/db/package.json", import.meta.url));
    const Database = require("better-sqlite3");
    const db = new Database(join(this.opts.dataDir, "rampart.db"), { fileMustExist: true });
    try {
      return db.prepare(sql).run(...params);
    } finally {
      db.close();
    }
  }
}

/**
 * Open ⌘K (retrying while the page hydrates) and type a query once its field has
 * the focus. Each press gets time: pressing again too soon would close it.
 */
export async function palette(page, query) {
  await page.waitForLoadState("networkidle");
  const field = page.locator("[role=dialog] [cmdk-input]:focus");
  let open = false;
  for (let i = 0; i < 4 && !open; i++) {
    await page.keyboard.press("Control+k");
    open = await field.waitFor({ timeout: 2000 }).then(() => true, () => false);
  }
  await page.keyboard.type(query);
}

/** Choose an option in a Base UI select by its accessible name. */
export async function pick(page, trigger, option) {
  await page.getByRole("combobox", { name: trigger }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

/** Selecting rows and acting on them (the bulk and bulk-lists flows). */
// Not a toast, which has the dialog role too.
const bulkDialog = (page) => page.locator("[data-slot=dialog-content]");
const bulkList = (page, heading) => bulkDialog(page).getByRole("list", { name: heading, exact: true });
export const bulkHelpers = {
  box: (page, name) => page.getByRole("checkbox", { name: `Select ${name}`, exact: true }),
  /** Names of the rows selected now, sorted. */
  selected: async (page) => (await page.locator("[role=row][aria-selected=true] [data-column=name]").allInnerTexts()).map((t) => t.trim()).sort(),
  bar: (page) => page.getByRole("toolbar", { name: "Actions for the selected rows" }),
  dialog: bulkDialog,
  /** The rows under one heading of the open dialog ("Left alone"): "name reason", sorted. */
  listed: async (page, heading) =>
    (await bulkList(page, heading).count())
      ? (await bulkList(page, heading).getByRole("listitem").allInnerTexts()).map((t) => t.trim().replace(/\s+/g, " ")).sort()
      : [],
  toast: (page, text) => page.locator("[data-slot=toast]").filter({ hasText: text }).last(),
  same: (a, b) => JSON.stringify(a) === JSON.stringify(b),
};

/**
 * What's wrong with the page as laid out now: content cut off at the main
 * panel's edge (not inside a scrolling or truncating box), the page scrolling
 * sideways, header items overlapping, and (touch) targets under 44px.
 */
export function layoutIssues({ touch }) {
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

export const bodyText = (page) => page.locator("body").innerText();

// TOTP, as an authenticator app computes it (RFC 6238: SHA-1, 30 s, 6 digits).
function base32(input) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of input.replace(/[\s=]/g, "").toUpperCase()) {
    value = (value << 5) | A.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
export function totp(key, at = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const mac = createHmac("sha1", base32(key)).update(counter).digest();
  const off = mac[mac.length - 1] & 0x0f;
  return String((mac.readUInt32BE(off) & 0x7fffffff) % 1e6).padStart(6, "0");
}
/** Wait for the next 30 s window: a code isn't accepted twice. */
export async function freshTotpWindow() {
  await sleep(30_000 - (Date.now() % 30_000) + 300);
}
