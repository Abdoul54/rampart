// Containers and ⌘K: the overview count links to the filtered list, filters, search,
// grouping by stack, j/k + Enter, the Env tab masking secrets (and Reveal), Stop
// from the Actions menu, finding a container in ⌘K and starting it from there,
// the confirmation before stopping Rampart itself, Remove behind the typed name,
// and a viewer's disabled actions with the reason.
//
// Needs a fresh stack (--token) and --docker-host: it runs its e2e-* containers
// (label rampart.e2e=1) in the stack's own daemon.
import { bodyText, palette, until } from "../lib.mjs";

const IMAGE = "alpine:3.22";
const LOOP = ["sh", "-c", "while true; do echo tick; sleep 2; done"];

/** @param {import("../lib.mjs").Run} run */
export default async function containers(run) {
  const { base } = run;
  const label = ["--label", "rampart.e2e=1"];
  run.docker("pull", "-q", IMAGE);
  run.docker("run", "-d", "--name", "e2e-web", ...label,
    "--label", "com.docker.compose.project=e2eshop", "--label", "com.docker.compose.service=web",
    "-e", "DATABASE_URL=postgres://app:Sup3rSecretPw@db:5432/app", "-e", "STRIPE_API_KEY=sk_live_e2e_9876", IMAGE, ...LOOP);
  run.docker("run", "-d", "--name", "e2e-sick", ...label, "--label", "com.docker.compose.project=e2eshop", "--label", "com.docker.compose.service=worker",
    "--health-cmd", "false", "--health-interval", "2s", "--health-retries", "1", IMAGE, ...LOOP);
  run.docker("run", "-d", "--name", "e2e-self", ...label, "--label", "rampart.self=true", IMAGE, ...LOOP);
  run.docker("run", "-d", "--name", "e2e-job", ...label, IMAGE, "true"); // exits: removable without Force
  run.must(await until(async () => run.docker("inspect", "-f", "{{.State.Health.Status}}", "e2e-sick") === "unhealthy", 30_000, 1000), "seeded: e2e-web, e2e-sick (unhealthy), e2e-self, e2e-job");

  const admin = await run.setupAdmin();
  const envId = (await run.api(admin, "GET", "/environments")).body.environments[0].id;
  const env = `${base}/env/${envId}`;
  const rowNames = (page) => page.locator("[role=row][aria-selected]").locator("[role=gridcell]:nth-child(2)").allInnerTexts();
  const toast = (page) => page.locator("[data-slot=toast-title]").last();
  const ok = (promise) => promise.then(() => true, () => false);

  // The overview's counts link to the filtered list.
  await admin.goto(env);
  await admin.getByRole("link", { name: "running", exact: true }).click();
  run.check(await ok(admin.waitForURL(/containers\?filter=running/)), "overview: \"running\" opens the filtered list");

  // List: filters, search, grouping.
  await admin.goto(`${env}/containers`);
  await admin.getByText("e2e-web").first().waitFor();
  await admin.getByRole("button", { name: /^Unhealthy/ }).click();
  await admin.waitForURL(/filter=unhealthy/);
  const unhealthy = (await rowNames(admin)).filter((n) => n.startsWith("e2e-"));
  run.check(unhealthy.length === 1 && unhealthy[0] === "e2e-sick", `Unhealthy filter: ${unhealthy.join(", ")}`);
  await admin.getByRole("button", { name: /^All/ }).click();
  await admin.getByRole("button", { name: "Group by stack" }).click();
  run.check(await ok(admin.getByText("e2eshop", { exact: true }).first().waitFor()), "grouped by stack: e2eshop");
  await admin.getByLabel("Search containers").fill("e2e-");
  await admin.waitForTimeout(11_000); // a second stats sample fills in CPU %
  await run.shot(admin, "01-containers");
  const found = await rowNames(admin);
  run.check(["e2e-web", "e2e-sick", "e2e-self", "e2e-job"].every((n) => found.includes(n)), `search "e2e-": ${found.join(", ")}`);

  // Keyboard: Escape clears and blurs the search, j/k move, Enter opens.
  await admin.keyboard.press("Escape");
  await admin.getByLabel("Search containers").fill("e2e-web");
  await admin.locator("body").click({ position: { x: 5, y: 890 } });
  await admin.keyboard.press("j");
  await admin.keyboard.press("k");
  await admin.keyboard.press("Enter");
  run.check(await ok(admin.getByRole("heading", { name: "e2e-web" }).waitFor()), "j/k + Enter opens e2e-web");
  await run.shot(admin, "02-detail-overview");

  // Env tab: masked, then revealed; Inspect hides them too.
  await admin.getByRole("tab", { name: "Env" }).click();
  const envText = await admin.getByRole("tabpanel").innerText();
  run.check(envText.includes("postgres://app:••••••@db:5432/app") && !envText.includes("Sup3rSecretPw"), "Env tab masks the password in DATABASE_URL");
  run.check(!envText.includes("sk_live_e2e_9876"), "Env tab masks STRIPE_API_KEY");
  await admin.getByRole("tab", { name: "Inspect" }).click();
  run.check(!/Sup3rSecretPw|sk_live_e2e_9876/.test(await admin.getByRole("tabpanel").innerText()), "Inspect tab hides the secrets");
  await admin.getByRole("tab", { name: "Env" }).click();
  await admin.getByText("DATABASE_URL", { exact: true }).locator("..").getByRole("button", { name: "Reveal" }).click();
  run.check(await ok(admin.getByText("Sup3rSecretPw", { exact: false }).waitFor()), "Reveal shows the value");
  await run.shot(admin, "03-env-revealed");

  // Stop from the Actions menu.
  await admin.getByRole("button", { name: "Actions" }).click();
  await admin.getByRole("menuitem", { name: "Stop" }).click();
  run.check(await ok(toast(admin).filter({ hasText: "stopped" }).waitFor({ timeout: 30_000 })), "Stop: toast says it stopped");

  // ⌘K: find the container, start it from the palette.
  await palette(admin, "e2e-web");
  await run.shot(admin, "04-palette");
  await admin.keyboard.press("Enter");
  await admin.getByRole("dialog", { name: "Command palette" }).getByRole("option", { name: /Start/ }).click();
  run.check(await ok(toast(admin).filter({ hasText: "started" }).waitFor({ timeout: 30_000 })), "⌘K: started from the palette");

  // Stopping the rampart.self container asks first.
  await admin.goto(`${env}/containers`);
  await admin.getByLabel("Search containers").fill("e2e-self");
  await admin.getByRole("button", { name: "Actions for e2e-self" }).click();
  await admin.getByRole("menuitem", { name: "Stop" }).click();
  run.check(await ok(admin.getByRole("dialog").getByText("Stop Rampart itself?").waitFor()), "stopping the self-labelled container asks for confirmation");
  await run.shot(admin, "05-self-confirm");
  await admin.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  run.check(run.docker("inspect", "-f", "{{.State.Running}}", "e2e-self") === "true", "cancel leaves it running");

  // Remove behind the typed name.
  await admin.getByLabel("Search containers").fill("e2e-job");
  await admin.getByRole("button", { name: "Actions for e2e-job" }).click();
  await admin.getByRole("menuitem", { name: /Remove/ }).click();
  const remove = admin.getByRole("dialog").getByRole("button", { name: "Remove container" });
  run.check(!(await remove.isEnabled()), "Remove is disabled until the name is typed");
  await admin.getByRole("dialog").getByRole("textbox").fill("e2e-job");
  await run.shot(admin, "06-remove-confirm");
  await remove.click();
  run.check(await ok(toast(admin).filter({ hasText: "removed" }).waitFor({ timeout: 30_000 })), "e2e-job removed after typing its name");
  run.check(!run.docker("ps", "-a", "--format", "{{.Names}}").split("\n").includes("e2e-job"), "e2e-job is gone from the daemon");

  // A viewer: actions disabled with the reason; no Reveal.
  await run.addUser(admin, { name: "Vic Viewer", email: "viewer@example.test", grants: [{ role: "viewer", environmentId: envId }] });
  const viewer = await run.signIn("viewer@example.test", { label: "viewer" });
  await viewer.goto(`${env}/containers`);
  await viewer.getByLabel("Search containers").fill("e2e-web");
  await viewer.getByRole("button", { name: "Actions for e2e-web" }).click();
  const stop = viewer.getByRole("menuitem", { name: "Stop" });
  run.check(await stop.isDisabled(), "viewer: Stop is disabled");
  await stop.hover({ force: true }); // the tooltip trigger wraps the disabled item
  run.check(await ok(viewer.getByText("Needs the operator or admin role").waitFor()), "viewer: a tooltip says which role it needs");
  await run.shot(viewer, "07-viewer-tooltip");
  await viewer.keyboard.press("Escape");
  await viewer.getByText("e2e-web").first().click();
  await viewer.getByRole("tab", { name: "Env" }).click();
  await viewer.getByRole("tabpanel").waitFor();
  run.check((await viewer.getByRole("button", { name: "Reveal" }).count()) === 0, "viewer: no Reveal");

  const actions = new Set((await run.audit(admin)).map((e) => e.action));
  for (const a of ["containers.stop", "containers.start", "containers.remove", "containers.reveal_env"]) run.check(actions.has(a), `audit: ${a}`);
  run.check(!/Something went wrong/.test(await bodyText(admin)), "no error screen");
}
