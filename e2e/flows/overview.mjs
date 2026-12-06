// The overview and The Line on a new install: the header of every page shows
// the open findings (counts next to the title, the 2px line under it), the
// overview's score dial says the score and grade, a first day says when the
// trend starts instead of drawing an empty chart, and "What changed" doesn't
// repeat the Posture list. A container added while the page is open shows up
// in The Line without a reload, and the host counts follow containers started
// or stopped at once (Docker events reach the page over the presence socket).
// A phone shows criticals in a chip. With a
// second environment, the home page is the fleet, and global pages sum the
// counts and take the line and score from the worst environment, named.
// Needs a fresh stack (--token, --docker-host): it starts nginx containers in
// the stack's own daemon.
import { sleep, until } from "../lib.mjs";

const IMAGE = "nginx:1.27-alpine";

/** @param {import("../lib.mjs").Run} run */
export default async function overview(run) {
  const page = await run.setupAdmin();
  const { base } = run;
  const api = (method, path, body) => run.api(page, method, path, body);
  const visible = async (locator, what, timeout = 10_000) =>
    run.check(await locator.first().waitFor({ timeout }).then(() => true, () => false), what);
  const envId = (await api("GET", "/environments")).body.environments[0].id;
  const header = page.locator("header").first();
  const lineLink = header.getByRole("link", { name: /^(Open findings|No open findings)/ });
  /** Scale of each severity's layer in The Line, critical first. */
  const lineStops = () =>
    page.getByTestId("the-line").evaluate((l) => [...l.children].reverse().map((c) => new DOMMatrix(getComputedStyle(c).transform).a));
  const evaluate = async () =>
    run.check(await until(async () => (await api("POST", `/environments/${envId}/posture/evaluate`)).status === 200, 90_000, 3000), "posture re-evaluated");
  const posture = async () => (await api("GET", `/environments/${envId}/posture`)).body.posture;

  run.docker("run", "-d", "-q", "--name", "web", IMAGE);
  await evaluate();
  const before = await posture();
  run.must(before.counts.medium + before.counts.low > 0, `nginx as root has open findings (${JSON.stringify(before.counts)})`);

  // The header: counts with labels, the line under them -----------------------------
  await page.goto(`${base}/env/${envId}`);
  await visible(lineLink, "header: the open findings next to the title");
  const label = await lineLink.getAttribute("aria-label");
  const expected = ["critical", "high", "medium", "low"].filter((s) => before.counts[s] > 0).map((s) => `${before.counts[s]} ${s}`).join(", ");
  run.check(label?.includes(expected), `header: the counts match the posture (${label})`);
  const text = await lineLink.innerText();
  run.check(!/0123456789/.test(text) && /\d/.test(text), `header: rolling digits read as the number, once (${JSON.stringify(text)})`);
  const stops = await lineStops();
  const length = Math.max(...stops);
  run.check(Math.abs(length - (100 - before.score) / 100) < 0.02, `The Line is the distance to 100 (${length.toFixed(3)} for score ${before.score})`);
  run.check(stops[0] === 0, "The Line: no critical segment without a critical finding");

  // The overview: dial, first-day trend, no repeated findings -----------------------
  const dial = page.getByRole("meter", { name: "Posture score" });
  await visible(dial, "overview: the score dial");
  run.check((await dial.getAttribute("aria-valuetext")) === `${before.score} out of 100, grade ${before.grade}`, "dial: says the score and the grade");
  await visible(page.getByText("The trend starts tomorrow", { exact: false }), "trend: the first day says when the trend starts");
  run.check((await page.getByRole("img", { name: /^Posture over/ }).count()) === 0, "trend: no empty 30-day chart on the first day");
  await visible(page.getByText("First day for this environment", { exact: false }), "what changed: the first day says it once");
  run.check((await page.getByRole("heading", { name: "New findings" }).count()) === 0, "what changed: doesn't repeat the Posture list on the first day");
  await sleep(300);
  await run.shot(page, "01-overview");

  // A riskier container while the page is open: The Line grows, no reload ----------
  run.docker("run", "-d", "-q", "--name", "risky", "--privileged", IMAGE);
  await evaluate();
  run.check(
    await until(async () => (await lineStops())[0] > 0, 45_000, 500),
    "The Line: a critical segment appears without a reload",
  );
  await visible(header.getByText("Critical", { exact: true }), "header: Critical, with its count");
  await sleep(500);
  await run.shot(page, "02-critical");

  // Host counts follow Docker: a container started behind Rampart's back, or stopped
  // through Rampart, shows in the overview at once (a container event), not at the
  // next poll (10 s) or health check (30 s) -------------------------------------------
  const runningLink = page.locator(`main a[href="/env/${envId}/containers?filter=running"]`).first();
  const running = async () => Number((await runningLink.innerText()).replace(/\D/g, ""));
  run.check(await until(async () => (await running()) === 2, 15_000, 250), `overview: 2 running (${await running()})`);
  let t0 = Date.now();
  run.docker("run", "-d", "-q", "--name", "third", IMAGE);
  run.check(await until(async () => (await running()) === 3, 5_000, 100), `overview: a container started outside Rampart counts at once (${Date.now() - t0} ms)`);
  const third = (await api("GET", `/environments/${envId}/containers`)).body.containers.find((c) => c.name === "third");
  t0 = Date.now();
  run.check((await api("POST", `/environments/${envId}/containers/${third.id}/stop`, {})).status === 200, "third stopped through Rampart");
  run.check(await until(async () => (await running()) === 2, 5_000, 100), `overview: stopping it through Rampart counts at once (${Date.now() - t0} ms)`);
  run.docker("rm", "-f", "third");

  // A phone: no line and no counts, but the criticals in a labelled chip ------------
  await page.setViewportSize({ width: 390, height: 844 });
  const chip = header.getByRole("link", { name: /^Open findings/ }).filter({ hasText: "critical" });
  await visible(chip, "phone: a labelled critical chip");
  run.check(!(await page.getByTestId("the-line").isVisible()), "phone: The Line is hidden");
  await run.shot(page, "02b-phone");
  await page.setViewportSize({ width: 1360, height: 900 });

  // A global page counts every environment the user can read -------------------------
  await page.goto(`${base}/audit`);
  await visible(lineLink, "audit: The Line on a page outside an environment");

  // Two environments: the home page is the fleet --------------------------------------
  const created = await api("POST", "/environments", { name: "staging", endpoint: run.opts.dockerHost });
  run.must(created.status === 201, "second environment added");
  await page.goto(`${base}/`);
  await visible(page.getByRole("heading", { name: "Fleet", exact: true }), "home: the fleet, with two environments");
  await visible(page.getByText("of 2 online", { exact: false }), "fleet: the summary counts both");
  await sleep(300);
  await run.shot(page, "03-fleet");

  // Outside an environment, with two: summed counts, the worst one's line, named --
  await page.goto(`${base}/audit`);
  run.check(
    await until(async () => /worst:/.test(await lineLink.innerText().catch(() => "")), 60_000, 1000),
    "audit: names the worst environment",
  );
  const fleet = (await api("GET", "/fleet")).body.environments.filter((r) => r.score !== null);
  const worst = [...fleet].sort((a, b) => a.score - b.score)[0];
  const globalLabel = (await lineLink.getAttribute("aria-label")) ?? "";
  run.check(globalLabel.includes(`Worst: ${worst.name}, score ${worst.score}`), `audit: the worst one's score (${globalLabel})`);
  const sum = (s) => fleet.reduce((n, r) => n + r.openFindings[s], 0);
  run.check(globalLabel.includes(`${sum("critical")} critical`), "audit: the counts are summed over both environments");
  const globalLength = Math.max(...(await lineStops()));
  run.check(Math.abs(globalLength - (100 - worst.score) / 100) < 0.02, `audit: The Line is the worst one's distance to 100 (${globalLength.toFixed(3)})`);
  await run.shot(page, "04-global");
}
