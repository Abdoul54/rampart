// UX fundamentals on a brand-new install: empty lists say what they are and
// offer the one action that fills them, the first-run checklist says what the
// scan step is waiting on, and a failed deploy's output stays readable after
// the job ends: in the stack's "last deploy" line, its Output tab (after a
// reload too), and from the audit row. Needs a fresh stack (--token); the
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

}
