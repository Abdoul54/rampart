// UX fundamentals on a brand-new install: empty lists say what they are and
// offer the one action that fills them, the first-run checklist says what the
// scan step is waiting on, and a failed deploy's output stays readable after
// the job ends: in the stack's "last deploy" line, its Output tab (after a
// reload too), and from the audit row. An address that leads nowhere says what
// is missing and links to its list, inside the app; the steps already done fold
// into one line; the password help starts with the command for the image. Needs a fresh stack (--token); the
// failing deploy asks Docker Hub for an image that doesn't exist.
import { sleep, until } from "../lib.mjs";

const MISSING_IMAGE = "rampart-e2e/does-not-exist:0.0.1";

/** @param {import("../lib.mjs").Run} run */
export default async function uxFundamentals(run) {
  const page = await run.setupAdmin();
  const { base } = run;
  const api = (method, path, body) => run.api(page, method, path, body);
  const visible = async (locator, what, timeout = 10_000) =>
    run.check(await locator.first().waitFor({ timeout }).then(() => true, () => false), what);
  const envId = (await api("GET", "/environments")).body.environments[0].id;
  const nav = page.getByRole("navigation", { name: "Main" });

  // First run: the checklist's scan step says why it can't finish yet --------------
  await page.goto(`${base}/env/${envId}`);
  await visible(page.getByText("Getting started"), "overview: the getting started checklist");
  await visible(page.getByText(/This host has no images yet: deploy a first stack|Downloading the vulnerability database/), "checklist: the scan step says what it's waiting on");
  await run.shot(page, "01-first-run");

  // Empty lists: what they are, and the one action --------------------------------
  const empties = [
    ["Containers", "No containers yet", "Create a stack"],
    ["Stacks", "No stacks yet", "Create a stack"],
    ["Images", "No images yet", "Pull an image"],
    ["Volumes", "No volumes yet", "Create a stack"],
  ];
  for (const [link, title, action] of empties) {
    await nav.getByRole("link", { name: link, exact: true }).click();
    await visible(page.getByText(title, { exact: true }), `${link}: "${title}"`);
    const button = page.getByRole("main").getByRole(/Pull/.test(action) ? "button" : "link", { name: action, exact: true });
    await visible(button, `${link}: offers "${action}"`);
  }
  await run.shot(page, "02-volumes-empty");
  await page.getByRole("main").getByRole("link", { name: "Create a stack", exact: true }).click();
  run.check(await page.waitForURL(/\/stacks\/new$/).then(() => true, () => false), "the empty state's action opens New stack");

  await page.goto(`${base}/env/${envId}/posture`);
  await visible(page.getByText("Nothing to check yet", { exact: true }), "Posture: nothing to check yet, on an empty host");

  await page.goto(`${base}/env/${envId}/images`);
  await page.getByRole("main").getByRole("button", { name: "Pull an image", exact: true }).click();
  await visible(page.getByRole("dialog"), "Images: the empty state's Pull an image opens the pull dialog");
  await page.keyboard.press("Escape");

  // A deploy that fails --------------------------------------------------------------
  const created = await api("POST", `/environments/${envId}/stacks`, { name: "broken", composeYaml: `services:\n  web:\n    image: ${MISSING_IMAGE}\n` });
  run.must(created.status === 201, "stack broken created");
  const stackId = created.body.stack.id;
  const check = await api("POST", `/environments/${envId}/stacks/${stackId}/check`);
  const counts = check.body.result.gate.counts;
  const dep = await api("POST", `/environments/${envId}/stacks/${stackId}/deploy`, { acknowledgedFindings: counts.blocking + counts.warning });
  run.must(dep.status === 202, "deploy started");
  const jobId = dep.body.job.id;
  const lastJob = async () => (await api("GET", `/environments/${envId}/stacks/${stackId}`)).body.stack.lastJob;
  run.must(await until(async () => (await lastJob())?.status === "failed", 120_000, 1000), "the deploy fails (the image doesn't exist)");

  // The stack page keeps it: "last deploy", exit code, View log.
  await page.goto(`${base}/env/${envId}/stacks/${stackId}`);
  await visible(page.getByText("last deploy"), "stack: shows the last deploy");
  await visible(page.getByText(/exit code [1-9]/), "stack: with its exit code");
  await page.getByRole("button", { name: "View log", exact: true }).click();
  const log = page.getByRole("log", { name: "Operation output" });
  await visible(log, "View log opens the kept output");
  await visible(log.getByText(/docker compose up/), "the log has the compose command");
  await visible(log.getByText(/does-not-exist|pull access denied|not found|denied/i), "the log has compose's error");
  run.check(new URL(page.url()).searchParams.get("job") === jobId, "the URL names the job (?job=)");
  await run.shot(page, "03-deploy-log");

  // Still there after a reload (kept, not just in this tab's memory).
  await page.reload();
  await visible(page.getByRole("log", { name: "Operation output" }).getByText(/docker compose up/), "the log survives a reload");
  await visible(page.getByRole("navigation", { name: "Recent operations" }).getByText("Deploy failed"), "Recent operations lists the failed deploy");

  // From the audit row.
  await page.goto(`${base}/audit?action=stacks.deploy`);
  const row = page.getByRole("row").filter({ hasText: "stacks.deploy" }).first();
  await visible(row, "audit: the deploy row");
  await row.getByRole("link", { name: "Log", exact: true }).click();
  run.check(await page.waitForURL((u) => u.pathname.endsWith(`/stacks/${stackId}`) && u.searchParams.get("job") === jobId).then(() => true, () => false), "audit row's Log opens that deploy's output");
  await visible(page.getByRole("log", { name: "Operation output" }).getByText(/docker compose up/), "and shows it");
  await sleep(300);
  await run.shot(page, "04-from-audit");

  // The checklist: what is done takes one line, what is left leads --------------------------
  await page.goto(`${base}/env/${envId}`);
  const checklist = page.locator("section[aria-labelledby=checklist-heading]");
  await visible(checklist.getByRole("button", { name: /^\d+ steps? done$/ }), "checklist: the finished steps are one line");
  const steps = async () => (await checklist.getByRole("listitem").allInnerTexts()).map((t) => t.replace(/\s+/g, " "));
  const folded = await steps();
  run.check(folded.length > 0 && !folded.some((t) => t.includes("(done)")), `checklist: only what is left is listed (${folded.length} steps)`);
  await checklist.getByRole("button", { name: /^\d+ steps? done$/ }).click();
  run.check((await steps()).some((t) => t.includes("(done)")), "checklist: opening the line lists them");
  await run.shot(page, "05-checklist");

  // An address that leads nowhere ---------------------------------------------------------------
  const nowhere = [
    [`/env/${envId}/containers/${"0".repeat(64)}`, /container/i, "Containers", `/env/${envId}/containers`],
    [`/env/${envId}/stacks/nope`, /stack/i, "Stacks", `/env/${envId}/stacks`],
    [`/env/${envId}/volumes/nope`, /volume/i, "Volumes", `/env/${envId}/volumes`],
    [`/env/${envId}/nope`, /page/i, null, null],
    ["/env/nope", /environment/i, null, null],
    ["/env/nope/containers", /environment/i, null, null],
    ["/settings/nope", /page/i, null, null],
    ["/nope", /page/i, null, null],
  ];
  for (const [path, says, list, href] of nowhere) {
    await page.goto(`${base}${path}`);
    const heading = page.getByRole("main").getByRole("heading", { level: 1 });
    await visible(heading, `${path.replace(envId, "…").slice(0, 40)}: a page of Rampart's own`);
    const text = (await page.getByRole("main").innerText()).replace(/\s+/g, " ");
    run.check(says.test(text) && !/404: This page could not be found/.test(text), `  says what is missing (${text.slice(0, 90)})`);
    const link = list ? page.getByRole("main").getByRole("link", { name: new RegExp(list, "i") }).last() : page.getByRole("main").getByRole("link").last();
    run.check((await link.count()) > 0 && (!href || (await link.getAttribute("href")) === href), `  and links ${list ? `to ${list}` : "somewhere useful"}`);
  }
  await page.goto(`${base}/env/${envId}/containers/${"0".repeat(64)}`);
  await visible(nav, "a missing container keeps the sidebar"); // the page fills in just after it loads
  await run.shot(page, "06-not-found");

  // Help on the login page: the command for how Rampart ships, first ------------------------------
  await page.goto(`${base}/help/reset-password`);
  const commands = (await page.locator("pre").allInnerTexts()).map((t) => t.trim());
  run.check(commands[0]?.startsWith("docker compose exec -it rampart node dist/reset-password.mjs"), `password help starts with the image's command (${commands[0]})`);
  run.check((await page.getByRole("button", { name: /^Copy/ }).count()) === commands.length, "and every command can be copied");
  await page.setViewportSize({ width: 390, height: 844 });
  const cut = await page.locator("pre").evaluateAll((list) => list.filter((el) => el.scrollWidth > el.clientWidth + 1).length);
  run.check(cut === 0 && (await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)), "on a phone, no command is cut off");
  await run.shot(page, "07-reset-help");
}
