// The lists: rows enter one after another on a list's first load and never
// again (a refetch, a filter or a new row just appears), a restarting
// container's dot pulses and the others don't, a container being stopped
// says "Stopping…" until Docker reports it exited, summary strips show their
// numbers once in the page text (rolling digits), and nothing loads behind a
// spinner. Needs a fresh stack (--token, --docker-host): it starts containers
// in the stack's own daemon.
import { sleep, until } from "../lib.mjs";

const IMAGE = "nginx:1.27-alpine";

/** @param {import("../lib.mjs").Run} run */
export default async function lists(run) {
  const page = await run.setupAdmin();
  const { base } = run;
  const api = (method, path, body) => run.api(page, method, path, body);
  const envId = (await api("GET", "/environments")).body.environments[0].id;
  const rows = page.getByRole("grid", { name: "Containers" }).getByRole("row");
  const entering = () => page.locator(".row-enter").count();

  run.docker("run", "-d", "-q", "--name", "web", IMAGE);
  run.docker("run", "-d", "-q", "--name", "web-2", IMAGE);
  // Exits at once and is restarted, again and again: "restarting" most of the time.
  run.docker("run", "-d", "-q", "--name", "flappy", "--restart", "always", "--entrypoint", "sh", IMAGE, "-c", "exit 1");

  // First load: the rows stagger in, then settle -------------------------------------
  await page.goto(`${base}/env/${envId}/containers`);
  await rows.nth(1).waitFor();
  const first = await page.locator(".row-enter").evaluateAll((els) => els.map((e) => getComputedStyle(e).animationDelay));
  run.check(first.length >= 3, `containers: rows enter on the first load (${first.length})`);
  run.check(new Set(first).size === first.length, `containers: each row a step later than the one above (${first.join(", ")})`);
  run.check(await until(async () => (await entering()) === 0, 3000, 100), "containers: the stagger settles and is gone");

  // A refetch or a new row doesn't replay it -------------------------------------------
  run.docker("run", "-d", "-q", "--name", "late", IMAGE);
  const late = page.getByRole("row").filter({ hasText: "late" });
  await late.first().waitFor({ timeout: 15_000 });
  run.check(!(await late.first().evaluate((r) => r.classList.contains("row-enter"))), "containers: a container added later just appears");
  run.check((await entering()) === 0, "containers: the refetch didn't stagger the list again");

  // Restarting pulses, running doesn't ---------------------------------------------------
  const flappy = page.getByRole("row").filter({ hasText: "flappy" }).first();
  run.check(
    await until(async () => (await flappy.innerText()).includes("Restarting"), 30_000, 500),
    "containers: the flapping container shows as Restarting",
  );
  const pulse = await flappy.locator(".status-pulse").count();
  run.check(pulse === 1, "containers: a restarting container's dot pulses");
  const still = await page.getByRole("row").filter({ hasText: "web-2" }).first().locator(".status-pulse").count();
  run.check(still === 0, "containers: a running container's dot is still");
  // e2e runs with reduced motion: the pulse is off there.
  run.check(
    (await flappy.locator(".status-pulse").evaluate((d) => getComputedStyle(d).animationName)) === "none",
    "containers: no pulse under reduced motion",
  );
  await run.shot(page, "01-containers");
  run.docker("rm", "-f", "flappy");

  // An action on its way says so, until Docker's answer is on screen -----------------
  // sh as PID 1 ignores SIGTERM: Stop waits out Docker's 10 s timeout.
  run.docker("run", "-d", "-q", "--name", "slow", "alpine:3.22", "sh", "-c", "while true; do sleep 1; done");
  const slow = page.getByRole("row").filter({ hasText: "slow" }).first();
  const slowState = async () => (await slow.locator("[data-column=state]").innerText()).trim();
  run.must(await until(async () => (await slowState()) === "Running", 20_000, 300), "containers: the slow container is listed as Running");
  await slow.getByRole("button", { name: "Actions for slow" }).click();
  await page.getByRole("menuitem", { name: "Stop", exact: true }).click();
  run.check(await until(async () => (await slowState()) === "Stopping…", 2000, 50), "containers: Stop says Stopping… at once");
  run.check((await slow.locator(".status-pulse").count()) === 1, "containers: the dot of a container being stopped pulses");
  // Sampled until it lands: never back to Running in between.
  const seen = ["Stopping…"];
  await until(async () => {
    const state = await slowState();
    if (seen.at(-1) !== state) seen.push(state);
    return state === "Exited";
  }, 20_000, 100);
  run.check(seen.join(" → ") === "Stopping… → Exited", `containers: Stopping… goes straight to Exited (${seen.join(" → ")})`);
  run.check((await slow.locator(".status-pulse").count()) === 0, "containers: the dot is still once it has stopped");

  // A list behind a skeleton (posture): the stagger waits for the rows ---------------
  run.check(
    await until(async () => (await api("POST", `/environments/${envId}/posture/evaluate`)).status === 200, 90_000, 3000),
    "posture re-evaluated",
  );
  await page.goto(`${base}/env/${envId}/posture`);
  const findings = page.getByRole("grid", { name: "Findings" }).getByRole("row");
  await findings.nth(1).waitFor({ timeout: 15_000 });
  run.check((await entering()) > 0, "posture: the findings stagger in when they arrive");
  await sleep(1000);
  // Filtering keeps the list on screen: no skeleton, no second stagger.
  await page.getByRole("group", { name: "Severity" }).getByRole("button", { name: "Low", exact: true }).click();
  await page.waitForURL(/severity=low/);
  run.check((await page.getByRole("status").filter({ hasText: "Loading findings" }).count()) === 0, "posture: a filter change shows no skeleton");
  run.check((await entering()) === 0, "posture: a filter change doesn't stagger again");

  // Summary strips: the number once in the text, digits drawn by CSS -------------------
  const strip = page.getByText("Score", { exact: true }).first().locator("xpath=../..");
  const text = await strip.innerText();
  run.check(/\d/.test(text) && !/0123456789/.test(text), `posture: the strip reads as numbers (${JSON.stringify(text.slice(0, 60))})`);
  run.check((await strip.locator(".rolling-digit").count()) > 0, "posture: the strip's numbers roll");
  const cellDigits = await page.getByRole("grid", { name: "Findings" }).locator(".rolling-digit").count();
  run.check(cellDigits === 0, "posture: no rolling digits inside the list");

  await page.goto(`${base}/env/${envId}/stacks`);
  await page.getByText("not managed by Rampart").first().waitFor();
  run.check((await page.locator("main .rolling-digit").count()) > 0, "stacks: the summary strip rolls");
  await page.goto(`${base}/env/${envId}/images`);
  const imageRows = page.getByRole("grid", { name: "Images" }).getByRole("row");
  await imageRows.nth(1).waitFor();
  run.check((await page.getByRole("grid", { name: "Images" }).locator(".rolling-digit").count()) === 0, "images: no rolling digits in rows");

  // Audit: the first page staggers, then settles -----------------------------------------
  await page.goto(`${base}/audit`);
  await page.getByRole("grid", { name: "Audit log" }).getByRole("row").nth(1).waitFor();
  run.check((await entering()) > 0, "audit: the first page staggers in");
  run.check(await until(async () => (await entering()) === 0, 3000, 100), "audit: and settles");
  await run.shot(page, "02-audit");
}
