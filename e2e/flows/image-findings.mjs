// A problem in an image is one finding, however many services use the image:
// one row on Posture (also counted once in The Line and the overview), with
// each service's own status inside. Accepting it for one service, then for the
// rest. An acceptance covers the secrets the image had then: a new image with
// another one opens the finding again. Then the same on a phone.
//
// Needs a fresh stack (--token, --docker-host): it seeds the stack's own
// daemon. Works with e2e/trivy-stand-in.mjs and with a real Trivy.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bulkHelpers, layoutIssues, palette, until } from "../lib.mjs";

const BASE = "alpine:3.22";
const RULE = "RP-I004";
// Stops at once: PID 1 ignores SIGTERM unless it says what to do with it.
const LOOP = ["sh", "-c", "trap 'exit 0' TERM; while true; do sleep 0.2; done"];
// Shaped like a GitHub token, made here: nothing token-shaped is committed.
const token = () => `ghp_${Array.from({ length: 36 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("")}`;

/** @param {import("../lib.mjs").Run} run */
export default async function imageFindings(run) {
  const { base } = run;
  const ok = (promise) => promise.then(() => true, () => false);
  const visible = async (locator, what, timeout = 10_000) => run.check(await ok(locator.first().waitFor({ timeout })), what);
  const { bar, box, dialog, listed, toast, same } = bulkHelpers;

  /** An image with a token in each of these files (and labels that say so, for the stand-in). */
  const tmp = mkdtempSync(join(tmpdir(), "rampart-e2e-image-"));
  const image = (tag, paths) => {
    const id = run.docker("create", BASE);
    for (const path of paths) {
      writeFileSync(join(tmp, "secret"), `GITHUB_TOKEN=${token()}\n`, { mode: 0o644 });
      run.docker("cp", "-q", join(tmp, "secret"), `${id}:${path}`);
    }
    run.docker("commit", "--change", `LABEL rampart.e2e.secrets="${paths.map((p) => `github-pat:${p}`).join(",")}"`, id, tag);
    run.docker("rm", "-f", id);
  };
  const service = (name) =>
    run.docker("run", "-d", "--name", `shop-${name}-1`, "--label", "com.docker.compose.project=shop", "--label", `com.docker.compose.service=${name}`, "shop-app:1", ...LOOP);
  const SERVICES = ["cron", "web", "worker"];

  run.docker("pull", "-q", BASE);
  image("shop-app:1", ["/srv/a.env"]);
  for (const s of SERVICES) service(s);

  const page = await run.setupAdmin();
  const api = (method, path, body) => run.api(page, method, path, body);
  const envId = (await api("GET", "/environments")).body.environments[0].id;
  const env = `${base}/env/${envId}`;
  const evaluate = () => until(async () => (await api("POST", `/environments/${envId}/posture/evaluate`)).status === 200, 90_000, 3000);
  const secrets = async () => (await api("GET", `/environments/${envId}/posture/findings?rule=${RULE}`)).body.findings;
  /** Scan the image the services run now, and wait for the posture to know the result. */
  const scanned = async (what) => {
    const imageId = run.docker("inspect", "-f", "{{.Image}}", "shop-web-1");
    const path = `/environments/${envId}/vulnerabilities/images/${imageId}`;
    const image = async () => (await api("GET", path)).body?.image;
    // Asked for once the list of images knows it; Rampart may have queued it by itself already.
    await until(async () => { const i = await image(); return i?.latest || i?.active || (await api("POST", `${path}/scan`)).status < 300; }, 30_000, 1000);
    run.must(await until(async () => { const i = await image(); return i?.latest?.status === "done" && !i.active; }, 240_000, 500), what);
    await evaluate();
  };
  await scanned("the image is scanned");
  run.must(await until(async () => (await secrets()).length === 3, 60_000, 1000), "one finding per service underneath");

  // One row, counted once ----------------------------------------------------------------
  const summary = (await api("GET", `/environments/${envId}/posture`)).body.posture;
  run.check(summary.counts.critical === 1, `counted once: 1 critical (${JSON.stringify(summary.counts)})`);
  await page.goto(`${env}/posture`);
  const grid = page.getByRole("grid", { name: "Findings" });
  const row = grid.getByRole("row").filter({ hasText: "Secret" }).filter({ hasText: "shop-app:1" });
  await visible(row, "Posture: a row for the image");
  run.check((await grid.getByRole("row").filter({ hasText: RULE }).count()) === 1, "one row, not one per service");
  run.check(/shop-app:1\s*3 services/.test(await row.innerText()), `with who uses it (${JSON.stringify(await row.innerText())})`);
  const line = page.locator("header").first().getByRole("link", { name: /^Open findings/ });
  run.check(/\b1 critical/.test((await line.getAttribute("aria-label")) ?? ""), `The Line counts it once (${await line.getAttribute("aria-label")})`);
  await run.shot(page, "01-posture");

  await page.goto(env);
  const worst = page.getByRole("list").filter({ hasText: "RP-" }).getByRole("listitem").filter({ hasText: RULE });
  await visible(worst, "overview: it's in the list");
  run.check((await worst.count()) === 1 && /3 services/.test(await worst.innerText()), "overview: once, with who uses it");
  await run.shot(page, "02-overview");
  await palette(page, "secret found");
  // Findings load once something is typed; the rule itself is listed too ("Rule: …").
  const option = page.getByRole("option", { name: /Secret found in the image/ }).filter({ hasNotText: "Rule:" });
  await visible(option.filter({ hasText: "shop-app:1 (3 services)" }), "⌘K: the image and who uses it");
  run.check((await option.count()) === 1, "⌘K: listed once");
  await run.shot(page, "03-palette");
  await page.keyboard.press("Escape");

  // Inside: the services, each with its own status -----------------------------------------
  await page.goto(`${env}/posture`);
  await row.getByRole("link").click();
  const sheet = page.getByRole("dialog");
  const users = sheet.getByRole("region", { name: "Used by" });
  await users.waitFor();
  const rows = async () => (await users.getByRole("button").allInnerTexts()).map((t) => t.trim().replace(/\s+/g, " "));
  run.check(same(await rows(), SERVICES.map((s) => `shop/${s} Open`)), `the panel lists the services (${JSON.stringify(await rows())})`);
  await run.shot(page, "04-panel");
  await users.getByRole("button", { name: /shop\/worker/ }).click();
  await visible(sheet.getByRole("heading", { name: "Affected containers of shop/worker" }), "picking one shows its containers");
  run.check((await users.getByRole("button", { name: /shop\/worker/ }).getAttribute("aria-current")) === "true", "and marks it");
  run.check(await ok(sheet.getByRole("link", { name: "shop-worker-1" }).waitFor({ timeout: 5000 })), "its container is linked");

  await sheet.getByRole("button", { name: "Accept risk for this one…" }).click();
  const accept = page.getByRole("dialog").filter({ hasText: "stops counting against the score" });
  run.check((await accept.innerText()).includes("covers the secrets found now"), `the dialog says what it covers`);
  await accept.getByLabel("Reason").fill("Only the worker's staging token, rotated weekly.");
  await run.shot(page, "05-accept-one");
  await accept.getByRole("button", { name: "Accept risk" }).click();
  run.check(await until(async () => (await rows()).some((t) => /^shop\/worker Accepted/.test(t)), 10_000), "accepted for the worker only");
  run.check((await rows()).filter((t) => t.endsWith("Open")).length === 2, "the other two stay open");
  await visible(sheet.getByText("/srv/a.env", { exact: true }), "the acceptance names the secret it covers");
  await run.shot(page, "06-accepted-one");
  await page.keyboard.press("Escape");
  run.check(await until(async () => /2 services/.test(await row.innerText()), 10_000), "Posture: still one row, for the two left open");

  // The rest in one go, from the list ------------------------------------------------------
  await box(page, `${RULE} in shop-app:1 (2 services)`).click();
  await bar(page).getByRole("button", { name: "Accept risk…" }).click();
  const takes = await listed(page, "Will be accepted");
  run.check(takes.length === 1 && takes[0].includes("shop/cron, shop/web"), `the dialog names the services (${JSON.stringify(takes)})`);
  await dialog(page).getByLabel("Reason").fill("Staging token, rotated weekly by the platform team.");
  await run.shot(page, "07-accept-rest");
  await dialog(page).getByRole("button", { name: /^Accept/ }).click();
  await visible(toast(page, "Accepted"), "accepted");
  run.check(await until(async () => (await row.count()) === 0, 10_000), "the row leaves the open list");
  const rowsInLog = (await run.audit(page)).filter((e) => e.action === "posture.accept");
  run.check(rowsInLog.length === 3, `one audit entry per service (${rowsInLog.length})`);
  await page.goto(`${env}/posture?status=accepted`);
  await visible(row.filter({ hasText: "Accepted until" }), "Accepted: one row again");
  await run.shot(page, "08-accepted");

  // A new image with the same secret keeps the acceptance; another secret doesn't ------------
  const replace = async (paths, what) => {
    for (const s of SERVICES) run.docker("rm", "-f", `shop-${s}-1`);
    image("shop-app:1", paths);
    for (const s of SERVICES) service(s);
    await scanned(what);
  };
  await replace(["/srv/a.env"], "a new image, same secret in the same file: scanned");
  run.check((await secrets()).every((f) => f.status === "accepted"), "it stays accepted (the value isn't compared)");
  await replace(["/srv/a.env", "/srv/b.env"], "a new image with one more secret: scanned");
  run.check(await until(async () => (await secrets()).every((f) => f.status === "open"), 60_000, 1000), "another secret opens the finding again, for every service");
  await page.goto(`${env}/posture`);
  await visible(row.filter({ hasText: "3 services" }), "Posture: back on the open list, one row");
  await row.getByRole("link").click();
  await visible(sheet.getByRole("listitem").filter({ hasText: "Accepted → Open" }), "the history says it opened again");
  await run.shot(page, "09-reopened");
  await page.keyboard.press("Escape");

  // A phone ----------------------------------------------------------------------------------
  const ctx = await page.context().browser().newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true, reducedMotion: "reduce", storageState: await page.context().storageState() });
  const phone = await ctx.newPage();
  await phone.goto(`${env}/posture`);
  const phoneRow = phone.getByRole("grid", { name: "Findings" }).getByRole("row").filter({ hasText: "shop-app:1" });
  await visible(phoneRow, "390px: the row, with the image");
  run.check(/3 services/.test(await phoneRow.innerText()), "390px: and who uses it");
  const issues = await phone.evaluate(layoutIssues, { touch: true });
  run.check(issues.length === 0, `390px: the list fits${issues.length ? `: ${issues.join("; ")}` : ""}`);
  await phone.screenshot({ path: join(run.opts.out, "10-phone-list.png") });
  await phoneRow.tap();
  const phoneUsers = phone.getByRole("dialog").getByRole("region", { name: "Used by" });
  await phoneUsers.waitFor();
  const small = await phoneUsers.getByRole("button").evaluateAll((bs) => bs.map((b) => b.getBoundingClientRect()).filter((r) => r.height < 43.5 || r.right > innerWidth + 1).length);
  run.check(small === 0, "390px: every service is a full touch target");
  await phone.screenshot({ path: join(run.opts.out, "11-phone-panel.png") });
  await ctx.close();
  rmSync(tmp, { recursive: true, force: true });
}
