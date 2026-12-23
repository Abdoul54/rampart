// Unsaved work. Leaving an editor with changes asks first, whatever the way
// out: a link, ⌘K, the environment switcher, the browser's Back, a reload, or
// closing the dialog it's in. "Keep editing" keeps everything typed; "Discard
// changes" goes on. Without changes, or once saved, nothing asks.
//
// Needs a fresh stack (--token).
import { palette, sleep } from "../lib.mjs";

/** @param {import("../lib.mjs").Run} run */
export default async function unsaved(run) {
  const { base } = run;
  const ok = (promise) => promise.then(() => true, () => false);
  const page = await run.setupAdmin();
  const api = (method, path, body) => run.api(page, method, path, body);
  const envId = (await api("GET", "/environments")).body.environments[0].id;
  const env = `${base}/env/${envId}`;
  const nav = page.getByRole("navigation", { name: "Main" });
  const ask = page.getByRole("alertdialog", { name: "Discard your changes?" });
  const asks = (what) => ok(ask.waitFor({ timeout: 3000 })).then((v) => run.check(v, `${what}: asks first`));
  const keep = async () => {
    if (!(await ask.isVisible())) return;
    await ask.getByRole("button", { name: "Keep editing" }).click();
    await ask.waitFor({ state: "hidden" });
  };
  const at = (re) => re.test(new URL(page.url()).pathname);

  // A new stack ---------------------------------------------------------------------------
  await page.goto(`${env}/stacks`);
  await page.getByRole("main").getByRole("link", { name: /New stack|Create a stack/ }).first().click();
  await page.waitForURL(/\/stacks\/new$/);
  await page.getByLabel("Name").waitFor();
  await nav.getByRole("link", { name: "Containers", exact: true }).click();
  run.check(await ok(page.waitForURL(/\/containers$/, { timeout: 15_000 })), "nothing typed: leaving doesn't ask");
  // Once the page is interactive: a link clicked earlier is a full page load, and then
  // Back is the browser's to ask about (checked further down).
  await page.goto(`${env}/stacks`);
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => (window.__samePage = true));
  await page.getByRole("main").getByRole("link", { name: /New stack|Create a stack/ }).first().click();
  await page.waitForURL(/\/stacks\/new$/);
  const name = page.getByLabel("Name");
  await name.fill("half-typed");
  run.must(await page.evaluate(() => window.__samePage === true), "the editor opened within the page");

  await nav.getByRole("link", { name: "Containers", exact: true }).click();
  await asks("a link in the sidebar");
  run.check(await ok(ask.getByText("half-typed", { exact: false }).or(ask.getByText(/stack/)).first().waitFor({ timeout: 1000 })), "and says what would be lost");
  run.check((await page.evaluate(() => document.activeElement?.textContent)) === "Keep editing", "the focus is on Keep editing, the safe choice");
  await run.shot(page, "01-ask");
  await page.keyboard.press("Escape");
  await sleep(300);
  run.check(at(/\/stacks\/new$/) && (await name.inputValue()) === "half-typed", "Escape keeps editing, with everything typed");

  await palette(page, "volumes");
  await page.keyboard.press("Enter");
  await asks("⌘K");
  await keep();
  run.check(at(/\/stacks\/new$/), "⌘K: still in the editor");

  await page.getByRole("button", { name: "Switch environment" }).click();
  await page.getByRole("menuitem", { name: "Manage environments" }).click();
  await asks("the environment switcher");
  await keep();

  await page.goBack();
  await asks("the browser's Back");
  await keep();
  await sleep(300);
  run.check(at(/\/stacks\/new$/) && (await name.inputValue()) === "half-typed", `Back, kept: the address and the text are still there (${page.url()})`);
  await page.goBack();
  await asks("Back a second time");
  if (await ask.isVisible()) await ask.getByRole("button", { name: "Discard changes" }).click();
  run.check(await ok(page.waitForURL(/\/stacks$/, { timeout: 15_000 })), `Back, discarded: goes to the page before (${page.url()})`);

  await page.goto(`${env}/stacks/new`);
  await name.fill("half-typed");
  let warned = false;
  page.once("dialog", async (d) => {
    warned = d.type() === "beforeunload";
    await d.dismiss();
  });
  await page.reload({ timeout: 3000 }).catch(() => {});
  run.check(warned, "a reload: the browser asks");
  run.check((await name.inputValue()) === "half-typed", "staying keeps the text");
  warned = false;
  page.once("dialog", async (d) => {
    warned = d.type() === "beforeunload";
    await d.dismiss();
  });
  await page.goBack({ timeout: 3000 }).catch(() => {});
  run.check(warned && (await name.inputValue()) === "half-typed", "Back to a page before a full load: the browser asks, staying keeps the text");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  run.check(await ok(page.waitForURL(/\/stacks\/(?!new)[^/]+$/, { timeout: 15_000 })) && !(await ask.isVisible()), "creating the stack leaves without asking");

  // An existing stack's compose file --------------------------------------------------------
  await page.getByRole("tab", { name: /Compose|Editor/ }).click();
  const editor = page.getByRole("textbox", { name: "Compose file" });
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("# a note");
  await page.getByText("Unsaved changes").waitFor();
  await page.getByRole("tab").first().click();
  await sleep(300);
  run.check(!(await ask.isVisible()), "another tab of the same stack doesn't ask");
  await page.getByRole("tab", { name: /Compose|Editor/ }).click();
  run.check(await page.getByText("Unsaved changes").isVisible(), "and the draft is still there");
  await nav.getByRole("link", { name: "Images", exact: true }).click();
  await asks("leaving an edited compose file");
  await keep();
  await page.getByRole("button", { name: /^Save(?! &)/ }).click();
  await page.getByText("Unsaved changes").waitFor({ state: "hidden" });
  await nav.getByRole("link", { name: "Images", exact: true }).click();
  run.check(await ok(page.waitForURL(/\/images$/, { timeout: 15_000 })), "once saved, it doesn't ask");

  // A policy, in a dialog ---------------------------------------------------------------------
  await page.goto(`${base}/settings/policies`);
  const policy = page.getByRole("dialog", { name: "New policy" });
  const newPolicy = page.getByRole("button", { name: "New policy", exact: true });
  await page.waitForLoadState("networkidle");
  await newPolicy.click();
  await policy.waitFor();
  await page.keyboard.press("Escape");
  run.check(await ok(policy.waitFor({ state: "hidden", timeout: 3000 })), "policy: untouched, Escape closes it");
  await newPolicy.click();
  await policy.getByLabel("Description").fill("Half a thought");
  await page.keyboard.press("Escape");
  await asks("policy, Escape");
  await keep();
  await page.mouse.click(5, 5);
  await asks("policy, a click outside");
  await keep();
  await policy.getByRole("button", { name: "Cancel" }).click();
  await asks("policy, Cancel");
  await run.shot(page, "02-policy");
  await page.keyboard.press("Escape");
  await sleep(300);
  run.check((await policy.isVisible()) && (await policy.getByLabel("Description").inputValue()) === "Half a thought", "policy: Escape on the question goes back to the policy, text kept");
  await policy.getByRole("button", { name: "Cancel" }).click();
  if (await ok(ask.waitFor({ timeout: 2000 }))) await ask.getByRole("button", { name: "Discard changes" }).click();
  run.check(await ok(policy.waitFor({ state: "hidden", timeout: 3000 })), "policy: discarding closes it");

  // A notification channel ------------------------------------------------------------------------
  await page.goto(`${base}/settings/notifications/new?type=webhook`);
  const channel = page.getByLabel("Name");
  await channel.waitFor();
  await page.waitForLoadState("networkidle");
  await nav.getByRole("link", { name: "Containers", exact: true }).click();
  run.check(await ok(page.waitForURL(/\/containers$/, { timeout: 15_000 })), "channel: untouched, leaving doesn't ask");
  await page.goto(`${base}/settings/notifications/new?type=webhook`);
  await channel.fill("On-call");
  await nav.getByRole("link", { name: "Containers", exact: true }).click();
  await asks("a half-filled channel");
  if (await ask.isVisible()) await ask.getByRole("button", { name: "Discard changes" }).click();
  run.check(await ok(page.waitForURL(/\/containers$/, { timeout: 15_000 })), "channel: discarding goes on to the link");
}
