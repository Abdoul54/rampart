// Policies & Gates: built-ins, a custom policy with a draft dry run, switching an
// environment to strict after a dry run, the blocked deploy with its fixes,
// break-glass, a running container flagged but not stopped, a weaker stack policy
// (reason + banner), accepting the risk from the gate, and the banner clearing on
// a clean deploy. Needs a fresh stack (--token) and pulls nginx:1.27-alpine in it.
import { bodyText } from "../lib.mjs";

const REASON = "Vendor appliance needs it until the Q1 upgrade lands";

/** @param {import("../lib.mjs").Run} run */
export default async function policies(run) {
  const page = await run.setupAdmin();
  const { base } = run;
  const api = (method, path, body) => run.api(page, method, path, body);
  const visible = async (locator, what, timeout = 10_000) =>
    run.check(await locator.first().waitFor({ timeout }).then(() => true, () => false), what);
  const gone = async (locator, what, timeout = 15_000) =>
    run.check(await locator.first().waitFor({ state: "detached", timeout }).then(() => true, () => false), what);

  const envId = (await api("GET", "/environments")).body.environments[0].id;
  const created = await api("POST", `/environments/${envId}/stacks`, { name: "shop", composeYaml: "services:\n  web:\n    image: nginx:1.27-alpine\n    privileged: true\n" });
  run.must(created.status === 201, "stack shop created (privileged nginx)");
  const stackId = created.body.stack.id;
  const waitJob = async () => {
    for (let i = 0; i < 120; i++) {
      const s = (await api("GET", `/environments/${envId}/stacks/${stackId}`)).body.stack;
      if (s.lastJob && s.lastJob.status !== "running") return run.check(s.lastJob.status === "succeeded", `${s.lastJob.kind} job ${s.lastJob.status}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    return run.check(false, "job finished");
  };

  // Settings → Policies ---------------------------------------------------------
  await page.getByRole("link", { name: "Policies" }).click();
  await page.waitForURL(/\/settings\/policies$/);
  await visible(page.getByRole("button", { name: "baseline", exact: true }), "built-in baseline listed");
  await visible(page.getByRole("button", { name: "strict", exact: true }), "built-in strict listed");
  await run.shot(page, "01-policies");
  await page.getByRole("button", { name: "strict", exact: true }).click();
  await visible(page.getByText("Built-in: read-only"), "a built-in opens read-only");
  await page.getByRole("tab", { name: "YAML" }).click();
  await visible(page.getByText("apiVersion: rampart/v1"), "YAML tab shows rampart/v1");
  await run.shot(page, "02-strict-yaml");
  await page.getByRole("button", { name: "Close" }).first().click();

  // Duplicate strict, block RP-C013 too, dry run the unsaved draft, create it.
  await page.getByRole("button", { name: "Actions for strict" }).click();
  await page.getByRole("menuitem", { name: "Duplicate" }).click();
  await visible(page.getByRole("heading", { name: "New policy" }), "Duplicate opens the editor");
  await page.getByRole("combobox", { name: "Action for RP-C013" }).click();
  await page.getByRole("option", { name: "Block" }).click();
  await page.getByRole("tab", { name: "Dry run" }).click();
  await page.getByRole("button", { name: "Dry run" }).click();
  await visible(page.getByText(/1 stack of 1 blocked on deploy/), "draft dry run: shop would be blocked");
  await run.shot(page, "03-draft-dry-run");
  await page.getByRole("button", { name: "Create policy" }).click();
  await visible(page.getByRole("button", { name: "strict-copy", exact: true }), "strict-copy created");

  // The environment → strict, after a dry run ---------------------------------------
  await page.getByRole("button", { name: "Change…" }).click();
  await page.getByRole("combobox", { name: "Policy" }).click();
  await page.getByRole("option", { name: /^strict · block/ }).click();
  await page.getByRole("button", { name: "Dry run" }).click();
  await visible(page.getByText(/1 stack of 1 blocked on deploy/), "environment dry run before switching");
  await run.shot(page, "04-env-dry-run");
  await page.getByRole("button", { name: "Save" }).click();
  await visible(page.getByText("local now uses strict"), "environment switched to strict");

  // Deploy: blocked, with fixes; break-glass ---------------------------------------
  await page.goto(`${base}/env/${envId}/stacks/${stackId}`);
  await visible(page.getByText("strict · block"), "stack shows its effective policy");
  await page.getByRole("button", { name: "Deploy" }).click();
  await visible(page.getByText(/Blocked by policy strict: 1 blocking item/), "deploy blocked by strict");
  await visible(page.getByText("Privileged container"), "the blocking item is listed");
  await visible(page.getByText(/^Fix: /), "the blocking item says how to fix it");
  await run.shot(page, "05-gate-blocked");
  await page.getByRole("button", { name: "Override…" }).click();
  await page.getByRole("button", { name: "Deploy with override" }).click();
  await visible(page.getByText(/Give a reason of at least 20 characters/), "an override needs a real reason");
  await page.getByLabel("Override reason").fill(REASON);
  await run.shot(page, "06-override");
  await page.getByRole("button", { name: "Deploy with override" }).click();
  await visible(page.getByText("Deployed past policy strict"), "break-glass banner on the stack", 60_000);
  await waitJob();
  await run.shot(page, "07-override-banner");
  run.check((await api("GET", `/environments/${envId}/stacks`)).body.stacks[0]?.overridden === true, "stacks list: overridden");

  // The running container: flagged, never stopped.
  await api("POST", `/environments/${envId}/posture/evaluate`);
  await page.goto(`${base}/env/${envId}/posture`);
  await visible(page.getByText("· blocks under strict"), "the running finding is flagged under strict");
  await visible(page.getByText(/violate the policy/), "the summary counts policy violations");
  await run.shot(page, "08-posture-flagged");
  const containers = (await api("GET", `/environments/${envId}/containers`)).body.containers;
  run.check(containers.some((c) => c.name.startsWith("shop-web") && c.state === "running"), "the flagged container is still running");

  // A stack policy weaker than the environment's: reason + banner ------------------------
  await page.goto(`${base}/env/${envId}/stacks/${stackId}`);
  await page.getByRole("button", { name: "Change…" }).click();
  await page.getByRole("combobox", { name: "Policy" }).click();
  await page.getByRole("option", { name: /^baseline · warn/ }).click();
  await visible(page.getByText("RP-C001 critical: block → warn"), "how it's weaker is listed");
  await page.getByRole("button", { name: "Use weaker policy" }).click();
  await visible(page.getByText(/Give a reason of at least 20 characters/), "a weaker stack policy needs a reason");
  await page.getByLabel("Reason").fill(REASON);
  await page.getByRole("button", { name: "Use weaker policy" }).click();
  await visible(page.getByText("Policy baseline is weaker than the environment's strict"), "weaker-policy banner");
  await run.shot(page, "09-weaker-banner");

  // Back to the environment's; accept the risk from the gate; a clean deploy -----------
  await page.getByRole("button", { name: "Change…" }).click();
  await page.getByRole("combobox", { name: "Policy" }).click();
  await page.getByRole("option", { name: /^Follow the environment/ }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await gone(page.getByText("Policy baseline is weaker"), "the weaker banner goes once the stack follows the environment");
  await page.getByRole("button", { name: "Actions" }).click();
  await page.getByRole("menuitem", { name: /Redeploy/ }).click();
  await visible(page.getByText(/Blocked by policy strict/), "redeploy blocked again");
  await page.getByText("Privileged container").click();
  await page.getByRole("button", { name: "Accept risk…" }).click();
  await page.getByLabel("Why is this risk acceptable here?").fill("Appliance image, isolated network, reviewed by security");
  await page.getByRole("button", { name: "Accept risk", exact: true }).click();
  await visible(page.getByRole("region", { name: "Accepted" }), "the gate re-checks: the item is accepted");
  await run.shot(page, "10-accepted");
  await page.getByRole("button", { name: /^Redeploy/ }).last().click();
  await waitJob();
  await page.reload();
  await gone(page.getByText("Deployed past policy strict"), "a clean deploy clears the break-glass banner");
  await run.shot(page, "11-clean");

  const actions = new Set((await run.audit(page)).map((e) => e.action));
  for (const a of ["policies.create", "policies.assign", "policies.dry_run", "stacks.deploy", "stacks.policy", "posture.accept", "stacks.redeploy"])
    run.check(actions.has(a), `audit: ${a}`);
  run.check(!/Something went wrong/.test(await bodyText(page)), "no error screen");
}
