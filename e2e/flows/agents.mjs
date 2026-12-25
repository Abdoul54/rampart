// Agents: Settings → Environments → Add → Agent with a live waiting state, the
// commands it shows run as they are on a second Docker host, the agent's
// details (version, remote address, key fingerprint, Rampart's TLS pin) and
// ⌘K. Stopping the agent's own container takes its dedicated confirmation and
// removing it the environment's name. Then the same host with a read-only
// agent: every change is disabled up front, with the reason. Revoke behind the
// typed name, re-enroll. Scans wait for the agent: they stay queued while it's
// away and through a restart of Rampart, one is cancelled, the others run once
// it's back, and revoking the agent drops what still waits. Last, the dialogs
// on a phone (390 px).
//
// Needs a fresh stack (e2e/stack.sh up starts the agent's Docker host too and
// writes E2E_AGENT_DOCKER_HOST and E2E_AGENT_URL to e2e/.stack/env; the
// environment variables override them).
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { bodyText, palette, sleep, until } from "../lib.mjs";

const ENV = "edge";
/** The agent image as Rampart names it (the release's minor tag); e2e/stack.sh loads it on the agent's host. */
const AGENT_IMAGE = `lo119/rampart-agent:${JSON.parse(readFileSync(new URL("../../apps/api/package.json", import.meta.url), "utf8")).version.replace(/\.\d+$/, "")}`;
const STACK_SH = fileURLToPath(new URL("../stack.sh", import.meta.url));
const DISCONNECT = `This disconnects ${ENV}. To reconnect you'll need access to that host (docker start rampart-agent).`;

export default async function agents(run) {
  const agentHost = run.opts.agentDockerHost;
  const agentUrl = run.opts.agentUrl;
  if (!agentHost || !agentUrl) throw new Error("no agent host: e2e/stack.sh up starts one unless E2E_AGENT=0");
  const dockerA = (...args) => execFileSync("docker", ["-H", agentHost, ...args], { encoding: "utf8" }).trim();
  const tmp = mkdtempSync(join(tmpdir(), "rampart-e2e-agent-"));
  /** A command the dialog shows, run as it is on the agent's host (only the env file's path changes). */
  const runShown = (command) => {
    for (const line of command.split("\n")) {
      const words = line.trim().split(/\s+/);
      if (words[0] === "rm") continue;
      if (words[0] !== "docker") throw new Error(`unexpected command: ${line}`);
      const args = words.slice(1).map((w) => (w === "rampart-enroll.env" ? join(tmp, "rampart-enroll.env") : w));
      dockerA(...args);
    }
  };
  // Anything left on the agent's host from an earlier run.
  for (const args of [["rm", "-f", "rampart-agent", "web"], ["volume", "rm", "rampart-agent", "data"], ["network", "rm", "backend"]]) {
    try {
      execFileSync("docker", ["-H", agentHost, ...args], { stdio: "ignore" });
    } catch {}
  }

  const page = await run.setupAdmin();
  const base = run.base;

  // 1. Add → Agent ------------------------------------------------------------
  await page.goto(`${base}/settings/environments`);
  await page.getByRole("button", { name: "Add environment" }).first().click();
  await page.getByRole("menuitem", { name: /Agent/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").waitFor();
  run.check((await dialog.getByRole("button", { name: "Pin Rampart's certificate" }).getAttribute("aria-pressed")) === "true", "the add dialog pins Rampart's certificate by default (it serves HTTPS)");
  await dialog.getByLabel("Name").fill(ENV);
  await dialog.getByLabel(/Rampart's address/).fill("http://nope");
  await dialog.getByRole("button", { name: "Create enrollment" }).click();
  run.check(await dialog.getByText("Use https://host[:port]", { exact: false }).isVisible().catch(() => false) || /https/.test(await dialog.innerText()), "an http address is refused in the form");
  await dialog.getByLabel(/Rampart's address/).fill(agentUrl);
  await run.shot(page, "01-add-agent-form");
  await dialog.getByRole("button", { name: "Create enrollment" }).click();
  await dialog.getByText(`Connect ${ENV}`).waitFor({ timeout: 10_000 });
  const blocks = () => dialog.locator("pre:visible").allInnerTexts();
  const [envFile] = await blocks();
  run.check(/RAMPART_ENROLL_TOKEN=rpa_/.test(envFile ?? "") && /RAMPART_PIN=sha256\//.test(envFile ?? "") && envFile.includes(`RAMPART_URL=${agentUrl}`), "the env file carries the address, the pin, the identity and the token");
  run.check(await dialog.getByRole("status").filter({ hasText: "Waiting for the agent to enroll" }).isVisible(), "it waits for the agent to enroll");
  run.check((await dialog.getByRole("tab").allInnerTexts()).join(",") === "Compose,docker run", "Compose and docker run tabs");
  await dialog.getByRole("tab", { name: "docker run" }).click();
  await dialog.locator("pre:visible").filter({ hasText: "docker run -d" }).waitFor();
  await sleep(400); // the colour transition (reduced motion keeps fades)
  const tabs = await dialog.getByRole("tab").evaluateAll((ts) => ts.map((t) => ({ active: t.hasAttribute("data-active"), color: getComputedStyle(t).color })));
  run.check(tabs[1]?.active && tabs[1].color !== tabs[0]?.color && tabs[1].color === "rgb(230, 234, 240)", "the selected tab reads in the foreground colour, the other muted");
  // The outgoing panel stays mounted while it exits: pick the blocks by what they are.
  const shown = await blocks();
  const runBlocks = [shown.find((b) => b.startsWith("docker run --rm")), shown.find((b) => b.startsWith("docker run -d"))].filter(Boolean);
  run.check(runBlocks.length === 2 && !runBlocks.join("\n").includes("rpa_"), "the commands themselves carry no token");
  run.check((await dialog.getByRole("button", { name: /^Copy / }).count()) >= 3, "every block has a copy button");
  await run.shot(page, "02-add-agent-steps");

  // On the host, as shown: save the file, enroll, start.
  writeFileSync(join(tmp, "rampart-enroll.env"), envFile);
  runShown(runBlocks[0]);
  rmSync(join(tmp, "rampart-enroll.env"));
  run.check(await until(() => dialog.getByRole("status").filter({ hasText: "Waiting for the agent to connect" }).isVisible(), 10_000), "enrolled: it waits for the agent to connect");
  runShown(runBlocks[1]);
  run.check(await until(() => dialog.getByRole("status").filter({ hasText: /^Connected/ }).isVisible(), 30_000), "connected, live, without a reload");
  const connected = await dialog.getByRole("status").filter({ hasText: /^Connected/ }).innerText();
  run.check(/agent \d+\.\d+\.\d+, full/.test(connected), `it says the host, version and mode (${connected.trim()})`);
  const open = dialog.getByText(`Open ${ENV}`, { exact: true });
  run.check((await open.isVisible()) && (await open.evaluate((el) => el.closest("a")?.getAttribute("href"))) === `/env/${(await run.api(page, "GET", "/environments")).body.environments.find((e) => e.name === ENV).id}`, "and links to the environment");
  await run.shot(page, "03-add-agent-connected");
  await dialog.locator('[data-slot="button"]').filter({ hasText: /^Close$/ }).click();

  // 2. The agent's details ---------------------------------------------------
  const row = page.locator("li").filter({ hasText: ENV });
  await until(async () => /Agent · full · \d/.test(await row.innerText()), 10_000);
  run.check(/Agent · full · \d/.test(await row.innerText()), "the environment's row shows the agent, its mode and version");
  await page.getByRole("button", { name: `Manage the agent of ${ENV}` }).click();
  const details = page.getByRole("dialog");
  await details.getByText("Key fingerprint").waitFor();
  await until(async () => (await details.innerText()).includes("Connected"), 10_000);
  const text = await details.innerText();
  run.check(text.includes("Connected") && text.includes("Full"), "details: connected, full");
  run.check(/Remote address\s+\S+/.test(text) && !/Remote address\s+Not reported/.test(text), "details: the remote address");
  run.check(/Key fingerprint\s+SHA256:/.test(text), "details: the key fingerprint");
  run.check(/sha256\/\S+/.test(text) && text.includes("agent.mjs repin sha256/"), "details: Rampart's current TLS pin and the repin command");
  await run.shot(page, "04-agent-details");
  await details.locator('[data-slot="button"]').filter({ hasText: /^Close$/ }).click();

  // ⌘K
  await palette(page, "agent edge");
  run.check(await page.getByRole("option", { name: /Agent: edge/ }).isVisible(), "⌘K: Agent: edge");
  await page.getByRole("option", { name: /Agent: edge/ }).click();
  run.check(await until(() => page.getByRole("dialog").getByText("Key fingerprint").isVisible(), 10_000), "⌘K opens the agent's details");
  await page.keyboard.press("Escape");
  await until(async () => !(await page.getByRole("dialog").isVisible()), 3_000);
  await palette(page, "add an agent");
  await run.shot(page, "04b-palette-add-agent");
  run.check(await until(() => page.getByRole("option", { name: "Add an agent" }).isVisible(), 3_000), "⌘K: Add an agent");
  await page.keyboard.press("Escape");

  // 3. The agent's own container ---------------------------------------------
  const envId = (await run.api(page, "GET", "/environments")).body.environments.find((e) => e.name === ENV).id;
  await page.goto(`${base}/env/${envId}/containers`);
  await page.getByRole("button", { name: "Actions for rampart-agent" }).click();
  await page.getByRole("menuitem", { name: "Stop" }).click();
  const confirm = page.getByRole("dialog");
  await confirm.getByText(`Stop the agent of ${ENV}?`).waitFor();
  run.check((await confirm.innerText()).includes(DISCONNECT), "stopping the agent: the dedicated confirmation, word for word");
  await run.shot(page, "05-stop-agent-confirm");
  await confirm.getByRole("button", { name: "Stop agent" }).click();
  run.check(await until(() => page.getByText(`${ENV} disconnected`).isVisible(), 20_000), "done: the environment says it disconnected (no error)");
  run.check(await until(async () => dockerA("inspect", "-f", "{{.State.Running}}", "rampart-agent") === "false", 15_000), "the agent's container stopped");
  dockerA("start", "rampart-agent");
  run.check(await until(async () => (await run.api(page, "GET", `/environments/${envId}/agent`)).body?.agent?.connected, 30_000), "docker start rampart-agent reconnects it");

  // In bulk it's left alone: that takes its own confirmation.
  await page.reload();
  await page.getByRole("checkbox", { name: "Select rampart-agent", exact: true }).click();
  await page.getByRole("toolbar", { name: "Actions for the selected rows" }).getByRole("button", { name: "Stop", exact: true }).click();
  run.check((await page.getByRole("dialog").innerText()).includes("This environment's own agent"), "in bulk: the agent is left alone, with the reason");
  run.check(await page.getByRole("dialog").getByText("Nothing to stop", { exact: true }).isVisible(), "in bulk: nothing else selected, nothing to stop");
  await page.keyboard.press("Escape");

  await page.reload();
  await page.getByRole("button", { name: "Actions for rampart-agent" }).click();
  await page.getByRole("menuitem", { name: "Remove…" }).click();
  const remove = page.getByRole("dialog");
  await remove.getByText(`Remove the agent of ${ENV}?`).waitFor();
  const removeButton = remove.getByRole("button", { name: "Remove agent" });
  await remove.getByRole("textbox").fill("rampart-agent");
  run.check(await removeButton.isDisabled(), "removing it: the container's name doesn't confirm");
  await remove.getByRole("textbox").fill(ENV);
  run.check(await removeButton.isEnabled(), "the environment's name does");
  await run.shot(page, "06-remove-agent-confirm");
  await remove.getByRole("button", { name: "Cancel" }).click();

  // 4. Read-only ----------------------------------------------------------------
  dockerA("create", "--name", "web", "--label", "rampart.e2e=1", AGENT_IMAGE, "version");
  dockerA("volume", "create", "data");
  dockerA("network", "create", "backend");
  const stack = await run.api(page, "POST", `/environments/${envId}/stacks`, { name: "shop", composeYaml: `services:\n  web:\n    image: ${AGENT_IMAGE}\n` });
  run.check(stack.status === 201, "a stack saved on the agent's host");
  dockerA("rm", "-f", "rampart-agent");
  const readOnlyRun = (await (async () => {
    // The read-only command, as the details dialog's re-enroll steps give it, is the same run line with the mode.
    return runBlocks[1].replace(" lo119/", " -e RAMPART_AGENT_MODE=read-only lo119/");
  })());
  runShown(readOnlyRun);
  run.check(await until(async () => (await run.api(page, "GET", `/environments/${envId}/agent`)).body?.agent?.mode === "read-only", 30_000), "the agent reconnects read-only");
  await sleep(1_000);

  const report = [];
  const CHANGE = /^(Start|Stop|Restart|Kill|Remove|Remove…|Delete|Prune|Prune…|Pull|Pull…|Pull image|Deploy|Redeploy|Down|Connect|Pull and redeploy)\b/;
  async function audit(path, name) {
    await page.goto(`${base}${path}`);
    await page.waitForLoadState("networkidle");
    await sleep(500);
    const enabled = [];
    for (const b of await page.getByRole("button").all()) {
      const label = ((await b.getAttribute("aria-label")) || (await b.innerText())).trim();
      if (CHANGE.test(label) && (await b.isVisible()) && (await b.isEnabled())) enabled.push(label);
    }
    const note = (await bodyText(page)).includes("This agent is read-only");
    report.push(`${name}: ${enabled.length ? `ENABLED ${enabled.join(", ")}` : "no change enabled"}${note ? ", says read-only" : ""}`);
    run.check(enabled.length === 0, `read-only, ${name}: no change action enabled${enabled.length ? ` (${enabled.join(", ")})` : ""}`);
    await run.shot(page, `07-read-only-${name.replace(/\W+/g, "-")}`);
    return note;
  }
  await audit(`/env/${envId}/containers`, "containers");
  // Selecting still works, and the bar says why nothing in it does.
  await page.getByRole("checkbox", { name: "Select web", exact: true }).click();
  const bulkBar = page.getByRole("toolbar", { name: "Actions for the selected rows" });
  const bulkButtons = bulkBar.getByRole("button", { name: /^(Start|Stop|Restart|Remove…)$/ });
  const bulkOff = await bulkButtons.evaluateAll((bs) => bs.map((b) => b.disabled));
  run.check(bulkOff.length === 4 && bulkOff.every(Boolean), `read-only, selected rows: every action disabled (${bulkOff.join(", ")})`);
  run.check((await bulkBar.innerText()).includes("This agent is read-only"), "read-only, selected rows: the bar says why");
  await run.shot(page, "07-read-only-bulk");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Actions for web" }).click();
  const items = await page.getByRole("menuitem").all();
  const enabledItems = [];
  for (const i of items) if ((await i.getAttribute("aria-disabled")) !== "true" && !(await i.isDisabled().catch(() => false))) enabledItems.push((await i.innerText()).trim());
  run.check(enabledItems.every((t) => t === "Open"), `read-only, container menu: only Open (${enabledItems.join(", ")})`);
  await page.getByRole("menuitem", { name: "Stop" }).hover().catch(() => {});
  run.check(await until(() => page.getByText("This agent is read-only").first().isVisible(), 3_000), "read-only, container menu: says why");
  await run.shot(page, "07-read-only-container-menu");
  await page.keyboard.press("Escape");
  const webId = dockerA("inspect", "-f", "{{.Id}}", "web");
  await audit(`/env/${envId}/containers/${webId}`, "container detail");
  await page.getByRole("tab", { name: "Terminal" }).click().catch(() => {});
  run.check(await until(() => page.getByText("This agent is read-only: it refuses terminals").isVisible(), 5_000), "read-only, terminal: says it refuses terminals");
  run.check(await audit(`/env/${envId}/stacks/${stack.body.stack.id}`, "stack"), "read-only, stack: says read-only");
  run.check(await audit(`/env/${envId}/images`, "images"), "read-only, images: says read-only");
  run.check(await audit(`/env/${envId}/volumes`, "volumes"), "read-only, volumes: says read-only");
  run.check(await audit(`/env/${envId}/networks`, "networks"), "read-only, networks: says read-only");
  await audit(`/env/${envId}/volumes/data`, "volume detail");
  const netId = dockerA("network", "inspect", "-f", "{{.Id}}", "backend");
  await audit(`/env/${envId}/networks/${netId}`, "network detail");
  await page.goto(`${base}/env/${envId}/containers`);
  await palette(page, "stop web");
  run.check(!(await page.getByRole("option", { name: /Stop/ }).first().isVisible().catch(() => false)), "read-only, ⌘K: no Stop");
  await page.keyboard.press("Escape");
  console.log(`  ..   ${report.join("\n  ..   ")}`);

  // 5. Revoke, re-enroll -------------------------------------------------------
  await page.goto(`${base}/settings/environments?agent=${envId}`);
  const manage = page.getByRole("dialog");
  await manage.getByText("Key fingerprint").waitFor();
  await manage.getByRole("button", { name: "Revoke…" }).click();
  const revoke = page.getByRole("dialog").filter({ hasText: `Revoke the agent of ${ENV}?` });
  await revoke.getByRole("textbox").fill("nope");
  run.check(await revoke.getByRole("button", { name: "Revoke agent" }).isDisabled(), "revoke: needs the environment's name");
  await revoke.getByRole("textbox").fill(ENV);
  await revoke.getByRole("button", { name: "Revoke agent" }).click();
  run.check(await until(() => page.getByText(`Agent of ${ENV} revoked`).isVisible(), 10_000), "revoked");
  run.check(await until(async () => !(await run.api(page, "GET", `/environments/${envId}/agent`)).body?.agent?.connected, 10_000), "its tunnel closed");
  await until(() => page.getByRole("dialog").getByText("Key fingerprint").isVisible(), 5_000);
  await page.getByRole("dialog").getByRole("button", { name: "New enrollment token…" }).click();
  await page.getByRole("dialog").getByLabel(/Rampart's address/).fill(agentUrl);
  await page.getByRole("dialog").getByRole("button", { name: "Issue a token" }).click();
  await page.getByRole("dialog").getByRole("status").filter({ hasText: "Waiting for the agent to enroll" }).waitFor({ timeout: 10_000 });
  const [reFile] = await page.getByRole("dialog").locator("pre:visible").allInnerTexts();
  writeFileSync(join(tmp, "rampart-enroll.env"), reFile);
  dockerA("rm", "-f", "rampart-agent");
  runShown(runBlocks[0]);
  runShown(runBlocks[1]);
  run.check(await until(() => page.getByRole("dialog").getByRole("status").filter({ hasText: /^Connected/ }).isVisible(), 30_000), "re-enrolled with a new token: connected again, live");
  await run.shot(page, "08-reenrolled");

  // 6. Scans wait for the agent ---------------------------------------------------
  await page.keyboard.press("Escape");
  const connected2 = async () => (await run.api(page, "GET", `/environments/${envId}/agent`)).body?.agent?.connected === true;
  const NAMES = ["slow-a:1", "slow-b:1", "slow-c:1", "slow-d:1"];
  // Small images, each its own, whose scan takes a few seconds (e2e/trivy-stand-in.mjs reads the label).
  for (const [i, name] of NAMES.entries()) {
    writeFileSync(join(tmp, "file"), `${i}`);
    execFileSync("sh", ["-c", `tar -C "$1" -c file | docker -H "$2" import --change 'LABEL rampart.e2e.slow=4000' - "$3"`, "sh", tmp, agentHost, name], { stdio: "ignore" });
  }
  const idOf = Object.fromEntries(NAMES.map((n) => [n, dockerA("image", "inspect", "-f", "{{.Id}}", n)]));
  const scanOf = async (name) => (await run.api(page, "GET", `/environments/${envId}/vulnerabilities/images/${idOf[name]}`)).body?.image;
  const waitingNow = async () => ((await run.api(page, "GET", `/environments/${envId}/vulnerabilities/waiting`)).body?.scans ?? []).map((s) => s.imageRef).filter((r) => NAMES.includes(r)).sort();
  await until(async () => (await waitingNow()).length > 0, 30_000, 200);
  for (const name of NAMES) await run.api(page, "POST", `/environments/${envId}/vulnerabilities/images/${idOf[name]}/scan`);
  dockerA("stop", "rampart-agent");
  run.must(await until(async () => !(await connected2()), 20_000), "the agent is away, with scans in the queue");
  // The one that runs now has its image already, or goes back to the queue.
  await sleep(6_000);
  const before = await waitingNow();
  run.must(before.length >= 3, `they wait (${before.join(", ")})`);
  await page.goto(`${base}/env/${envId}/vulnerabilities`);
  const list = page.getByRole("region", { name: /waiting for the agent/ });
  run.check(await until(() => list.isVisible(), 15_000), "Vulnerabilities: the scans waiting for the agent are listed");
  run.check((await page.getByText("Waiting to scan").count()) === 0, "and nothing spins in the sidebar for as long as that takes");
  await run.shot(page, "09-waiting-scans");

  process.stdout.write((await promisify(execFile)(STACK_SH, ["restart-api"], { timeout: 150_000 })).stdout);
  run.must(await until(async () => (await run.api(page, "GET", "/environments")).status === 200, 60_000, 1000), "Rampart restarted");
  await sleep(5_000); // time to fail them, if it would
  run.check(JSON.stringify(await waitingNow()) === JSON.stringify(before), `after the restart, the same scans wait (${(await waitingNow()).join(", ")})`);
  await page.goto(`${base}/settings/scanner`);
  run.check(await until(() => page.getByText(`waiting for the agent of ${ENV}`).first().isVisible(), 15_000), "Settings, Scanner: says what they wait for");
  await run.shot(page, "10-scanner-queue");

  const [dropped, ...kept] = before;
  await page.goto(`${base}/env/${envId}/vulnerabilities`);
  await list.getByRole("button", { name: `Cancel the scan of ${dropped}` }).click();
  run.check(await until(async () => !(await waitingNow()).includes(dropped), 10_000), `${dropped}: cancelled`);
  run.check(await until(async () => (await list.getByRole("listitem").filter({ hasText: dropped }).count()) === 0, 10_000), "and gone from the list");
  run.check((await run.audit(page)).some((e) => e.action === "scans.cancel" && e.targetRef === idOf[dropped]), "with its audit entry");

  dockerA("start", "rampart-agent");
  run.must(await until(connected2, 40_000), "the agent is back");
  run.check(await until(async () => (await Promise.all(kept.map(scanOf))).every((i) => i?.latest?.status === "done" && !i.active), 90_000, 1000), "the others ran, by themselves");
  const cancelled = await scanOf(dropped);
  run.check(cancelled?.history?.[0]?.status === "cancelled" && !cancelled.active, `the cancelled one didn't (${cancelled?.history?.[0]?.status})`);
  await page.goto(`${base}/env/${envId}/vulnerabilities`);
  await until(() => page.getByRole("grid").getByText(kept[0]).first().isVisible(), 15_000);
  await run.shot(page, "11-scans-done");

  // Revoked with scans waiting: they go with it.
  for (const name of NAMES) await run.api(page, "POST", `/environments/${envId}/vulnerabilities/images/${idOf[name]}/scan`);
  dockerA("stop", "rampart-agent");
  await until(async () => !(await connected2()), 20_000);
  await sleep(6_000);
  const left = await waitingNow();
  run.check(left.length >= 3, `scans wait again (${left.join(", ")})`);
  await page.goto(`${base}/settings/environments?agent=${envId}`);
  await page.getByRole("dialog").getByRole("button", { name: "Revoke…" }).click();
  const revokeAgain = page.getByRole("dialog").filter({ hasText: `Revoke the agent of ${ENV}?` });
  run.check((await revokeAgain.innerText()).includes("Scans waiting for the agent are dropped"), "revoke: the dialog says the waiting scans go too");
  await sleep(400); // the dialog's fade
  await run.shot(page, "12-revoke-with-scans");
  await revokeAgain.getByRole("textbox").fill(ENV);
  await revokeAgain.getByRole("button", { name: "Revoke agent" }).click();
  run.check(await until(async () => (await waitingNow()).length === 0, 10_000), "revoked: nothing waits any more");

  // 7. A phone (390 px) ----------------------------------------------------------
  const phone = await page.context().browser().newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce", storageState: await page.context().storageState() });
  const p = await phone.newPage();
  const fits = async (name) => {
    const r = await p.evaluate(() => {
      const d = document.querySelector("[role=dialog]")?.getBoundingClientRect();
      return { sw: document.documentElement.scrollWidth, w: innerWidth, d: d ? { l: d.left, r: d.right } : null };
    });
    run.check(r.sw <= r.w + 1 && (!r.d || (r.d.l >= -1 && r.d.r <= r.w + 1)), `390px, ${name}: fits (page ${r.sw}px${r.d ? `, dialog ${Math.round(r.d.l)}..${Math.round(r.d.r)}` : ""})`);
    await p.screenshot({ path: join(run.opts.out, `13-phone-${name.replace(/\W+/g, "-")}.png`), fullPage: false });
  };
  await p.goto(`${base}/settings/environments`);
  await p.waitForLoadState("networkidle");
  await fits("environments");
  await p.goto(`${base}/settings/environments?add=agent`);
  await p.getByRole("dialog").getByLabel("Name").waitFor();
  await fits("add agent form");
  await p.getByRole("dialog").getByLabel("Name").fill("phone-test");
  await p.getByRole("dialog").getByLabel(/Rampart's address/).fill(agentUrl);
  await p.getByRole("dialog").getByRole("button", { name: "Create enrollment" }).click();
  await p.getByRole("dialog").getByText("Connect phone-test").waitFor();
  await fits("add agent steps");
  await p.getByRole("dialog").getByRole("tab", { name: "docker run" }).click();
  await fits("add agent docker run");
  await p.goto(`${base}/settings/environments?agent=${envId}`);
  await p.getByRole("dialog").getByText("Key fingerprint").waitFor();
  await fits("agent details");
  await phone.close();

  rmSync(tmp, { recursive: true, force: true });
}
