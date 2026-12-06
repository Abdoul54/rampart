// Selecting several containers and acting on them at once. Checkboxes, Shift for
// a range, x, Ctrl+A (only the rows a filter shows), Escape, and a filter that
// lets go of what it hides; violet means selected while the j/k cursor is a
// neutral outline. Stop, start and remove run in the background with a result
// for every container: Rampart's own is left alone with the reason, a failure in
// the middle doesn't stop the rest, and the results can be opened. Removing lists
// every name and takes a typed word. Then the audit rows. The other lists and the
// phone are in bulk-lists.
//
// Needs a fresh stack (--token, --docker-host): it seeds the stack's own daemon.
import { bulkHelpers, sleep, until } from "../lib.mjs";

const IMAGE = "alpine:3.22";
// Stops at once: PID 1 ignores SIGTERM unless it says what to do with it.
const LOOP = ["sh", "-c", "trap 'exit 0' TERM; while true; do sleep 0.2; done"];
// Takes Docker's whole 10 s to stop: long enough to see it on its way.
const STUBBORN = ["sh", "-c", "trap '' TERM; while true; do sleep 1; done"];

/** @param {import("../lib.mjs").Run} run */
export default async function bulk(run) {
  const { base } = run;
  const ok = (promise) => promise.then(() => true, () => false);
  const names = () => run.docker("ps", "-a", "--format", "{{.Names}}").split("\n");
  const running = () => run.docker("ps", "--format", "{{.Names}}").split("\n");

  run.docker("pull", "-q", IMAGE);
  for (let i = 1; i <= 5; i++) run.docker("run", "-d", "--name", `job-${i}`, IMAGE, ...LOOP);
  run.docker("run", "-d", "--name", "job-slow", IMAGE, ...STUBBORN);
  run.docker("run", "-d", "--name", "job-self", "--label", "rampart.self=true", IMAGE, ...LOOP);
  run.docker("run", "-d", "--name", "other", IMAGE, ...LOOP);
  // Can't start: "other-port" already has the port.
  run.docker("run", "-d", "--name", "other-port", "-p", "8099:80", IMAGE, ...LOOP);
  run.docker("create", "--name", "job-taken", "-p", "8099:80", IMAGE, ...LOOP);

  const admin = await run.setupAdmin();
  const envId = (await run.api(admin, "GET", "/environments")).body.environments[0].id;
  const env = `${base}/env/${envId}`;
  const { box, selected, bar, dialog, listed, toast, same } = bulkHelpers;

  // Picking rows ---------------------------------------------------------------------
  await admin.goto(`${env}/containers`);
  await box(admin, "job-1").waitFor();
  run.check((await bar(admin).count()) === 0, "nothing selected: no action bar");
  await box(admin, "job-1").click();
  run.check(same(await selected(admin), ["job-1"]), "a checkbox picks its row");
  run.check(await bar(admin).isVisible(), "the action bar shows");
  run.check(!/containers\/[0-9a-f]{12}/.test(admin.url()), "and doesn't open the container");
  await box(admin, "job-4").click({ modifiers: ["Shift"] });
  run.check(same(await selected(admin), ["job-1", "job-2", "job-3", "job-4"]), `Shift-click picks the range: ${(await selected(admin)).join(", ")}`);
  run.check((await bar(admin).innerText()).includes("4 selected"), "the bar counts them");
  run.check((await admin.getByRole("checkbox", { name: "Select all" }).getAttribute("aria-checked")) === "mixed", "the header's checkbox says part of them are");
  await run.shot(admin, "01-range");
  await admin.keyboard.press("Escape");
  run.check((await selected(admin)).length === 0 && (await bar(admin).count()) === 0, "Escape lets go of all of them");

  // Keyboard: the cursor is an outline, the selection is violet.
  await admin.mouse.move(5, 5);
  await admin.keyboard.press("j");
  await admin.keyboard.press("k");
  const look = (sel) => admin.locator(sel).first().evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, outline: getComputedStyle(el).outlineStyle }));
  const cursor = await look("[role=row][data-cursor]");
  run.check(cursor.outline === "solid" && cursor.bg === "rgba(0, 0, 0, 0)", `the cursor is an outline without a fill (${JSON.stringify(cursor)})`);
  await admin.keyboard.press("x");
  const violet = await look("[role=row][aria-selected=true]");
  run.check((await selected(admin)).length === 1 && violet.bg === "rgb(27, 26, 55)", `x picks the row under the cursor, in violet (${violet.bg})`);
  await admin.keyboard.press("j");
  await admin.keyboard.press("j");
  await admin.keyboard.press("Shift+X");
  run.check((await selected(admin)).length === 3, "Shift+x picks the range from the last one");
  await run.shot(admin, "02-keyboard");
  await admin.keyboard.press("Escape");

  // Ctrl+A takes what the search shows; the search lets go of what it hides.
  const search = admin.getByLabel("Search containers");
  await search.fill("job-");
  await search.press("Control+a");
  run.check((await selected(admin)).length === 0, "Ctrl+A in the search box selects its text, not rows");
  await admin.getByRole("grid", { name: "Containers" }).focus();
  await admin.keyboard.press("Control+a");
  const all = ["job-1", "job-2", "job-3", "job-4", "job-5", "job-self", "job-slow", "job-taken"];
  run.check(same(await selected(admin), all), `Ctrl+A picks every row shown, none of the others: ${(await selected(admin)).join(", ")}`);
  await search.fill("job-1");
  await search.fill("");
  run.check(same(await selected(admin), ["job-1"]), "a filter lets go of the rows it hides, for good");
  await search.press("Escape");
  run.check(same(await selected(admin), ["job-1"]), "Escape in the search leaves the selection alone");

  // Stop: the names, what is left alone, then a job -------------------------------------
  await search.fill("job-");
  await admin.getByRole("checkbox", { name: "Select all" }).click();
  const stop = bar(admin).getByRole("button", { name: "Stop" });
  await stop.focus();
  await admin.keyboard.press("Enter");
  run.check(await ok(dialog(admin).getByText("Stop 6 containers?").waitFor({ timeout: 5000 })), "Enter on a focused button presses it (it doesn't open the row)");
  run.check(same(await listed(admin, "Will be stopped"), ["job-1", "job-2", "job-3", "job-4", "job-5", "job-slow"]), "the dialog names what will be stopped");
  run.check(same(await listed(admin, "Left alone"), ["job-self Rampart's own container", "job-taken Not running"]), `and what is left alone, with the reason: ${(await listed(admin, "Left alone")).join("; ")}`);
  await run.shot(admin, "03-stop-confirm");
  await admin.keyboard.press("Escape");
  run.check((await dialog(admin).count()) === 0 && (await selected(admin)).length === 8, "Escape closes the dialog and keeps the selection");
  const otherTab = await admin.context().newPage();
  await otherTab.goto(`${env}/volumes`);
  await otherTab.getByRole("grid", { name: "Volumes" }).waitFor();
  await sleep(1000);
  await stop.click();
  await dialog(admin).getByRole("button", { name: "Stop 6 containers" }).click();
  const pill = (page) => page.getByRole("button", { name: /^Activity: Stopping 6 containers/ });
  run.check(await ok(pill(admin).waitFor({ timeout: 5000 })), "the Activity island shows it running");
  run.check(await ok(pill(otherTab).waitFor({ timeout: 3000 })), "and so does another tab, at once");
  await otherTab.close();
  run.check((await selected(admin)).length === 0, "the selection is let go once it started");
  const slow = admin.getByRole("row").filter({ hasText: "job-slow" });
  run.check(await until(async () => (await slow.innerText()).includes("Stopping…"), 8000, 100), "a container on its way says Stopping…");
  await run.shot(admin, "04-running");
  run.check(await ok(toast(admin, "Stopped 6 containers").waitFor({ timeout: 40_000 })), "a toast says it's done");
  run.check(running().includes("job-self") && !running().some((n) => /^job-(\d|slow)/.test(n)), "in Docker: six stopped, Rampart's own still running");
  run.check(await until(async () => (await slow.innerText()).includes("Exited"), 5000, 200), "the list shows Exited");

  // Start: at once, with a failure in the middle ----------------------------------------
  await admin.getByRole("checkbox", { name: "Select all" }).click();
  await bar(admin).getByRole("button", { name: "Start", exact: true }).click();
  const partial = toast(admin, "Started 6 of 8 containers");
  run.check(await ok(partial.waitFor({ timeout: 40_000 })), "a partial result says how many of how many");
  run.check((await partial.innerText()).includes("1 skipped, 1 failed"), "and counts the skipped and the failed");
  await run.shot(admin, "05-partial-toast");
  await partial.getByRole("button", { name: "View results" }).click();
  run.check(await ok(dialog(admin).getByText("Started 6 of 8 containers").waitFor({ timeout: 5000 })), "View results opens the list");
  const failed = await listed(admin, "Failed");
  run.check(failed.length === 1 && /^job-taken .*port/i.test(failed[0]), `the failed one, with Docker's reason: ${failed.join("; ").slice(0, 160)}`);
  run.check(same(await listed(admin, "Skipped"), ["job-self Already running"]), "the skipped one, with the reason");
  run.check((await listed(admin, "Started")).length === 6, "and the six that started");
  await run.shot(admin, "06-results");
  await dialog(admin).getByRole("button", { name: "Close" }).first().click();
  run.check(await until(async () => (await dialog(admin).count()) === 0, 3000, 50), "Close closes it");

  // The toast is still up: it must not cover the actions of the next selection.
  await box(admin, "job-1").click();
  if (await partial.isVisible()) {
    const [t, b] = [await partial.boundingBox(), await bar(admin).boundingBox()];
    run.check(t.y + t.height <= b.y || t.x >= b.x + b.width, `a toast sits clear of the bar (${Math.round(t.y + t.height)} ≤ ${Math.round(b.y)})`);
  }
  await admin.keyboard.press("Escape");

  // Remove: every name, a typed word, Force only when asked ------------------------------
  await run.docker("stop", "-t", "0", "job-1");
  run.must(await until(async () => (await admin.getByRole("row").filter({ hasText: "job-1" }).innerText()).includes("Exited"), 20_000, 300), "job-1 shows as exited");
  await admin.getByRole("checkbox", { name: "Select all" }).click();
  await bar(admin).getByRole("button", { name: "Remove…" }).click();
  run.check(same(await listed(admin, "Will be removed"), ["job-1", "job-taken"]), `only the stopped ones without Force: ${(await listed(admin, "Will be removed")).join(", ")}`);
  await dialog(admin).getByRole("checkbox", { name: /^Force/ }).click();
  run.check((await listed(admin, "Will be removed")).length === 7 && same(await listed(admin, "Left alone"), ["job-self Rampart's own container"]), "Force adds the running ones, never Rampart's own");
  const remove = dialog(admin).getByRole("button", { name: "Remove 7 containers" });
  await dialog(admin).getByRole("textbox").fill("job-1");
  run.check(await remove.isDisabled(), "a name isn't the word: Remove stays disabled");
  await dialog(admin).getByRole("textbox").fill("remove");
  await run.shot(admin, "07-remove-confirm");
  // Renamed behind the dialog's back: what was read isn't what is there.
  run.docker("rename", "job-5", "precious");
  await remove.click();
  const removed = toast(admin, "Removed 6 of 7 containers");
  run.check(await ok(removed.waitFor({ timeout: 40_000 })), "removed, but for one");
  await removed.getByRole("button", { name: "View results" }).click();
  run.check(same(await listed(admin, "Skipped"), ["job-5 Now called precious"]), `a container renamed since is left alone: ${(await listed(admin, "Skipped")).join("; ")}`);
  await dialog(admin).getByRole("button", { name: "Close" }).first().click();
  run.check(same(names().filter((n) => /^(job|precious|other)/.test(n)).sort(), ["job-self", "other", "other-port", "precious"]), `in Docker: ${names().sort().join(", ")}`);

  // The audit log: the request, a row per container, a summary.
  const rows = (await run.audit(admin)).filter((r) => r.action.startsWith("containers."));
  const finished = rows.filter((r) => r.action === "containers.bulk_remove_finished");
  const jobId = finished[0]?.metadata?.jobId;
  run.check(finished.length === 1 && finished[0].metadata.done === 6 && finished[0].metadata.skipped === 1, "audit: one summary row with the counts");
  run.check(rows.filter((r) => r.action === "containers.remove" && r.metadata?.bulk === jobId).length === 7, "audit: one row per container");
  run.check(rows.some((r) => r.action === "containers.bulk_remove" && r.metadata?.jobId === jobId), "audit: and the request");
}
