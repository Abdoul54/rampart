// A recorded walk through the shell's motion, to review timing by eye: the
// sidebar indicator and route transitions, the tab indicator, and the Activity
// island (a pull and a stack deploy running at once, the pill, the panel with
// live output, the "done" moment, folding away). Unlike the other flows it runs
// with animations on, and saves a video:
//
//   e2e/.shots/motion-tour/motion-tour.webm
//
// Needs a fresh stack (--token) and --docker-host; pulls redis, nginx and
// postgres images inside dind. Step through the video frame by frame in a
// player (mpv: "." and ","), or watch it at 0.25x.
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { ADMIN, sleep, until } from "../lib.mjs";

/** Long enough to see a transition settle and the page at rest. */
const BEAT = 1200;

/** @param {import("../lib.mjs").Run} run */
export default async function motionTour(run) {
  const admin = await run.setupAdmin();
  const api = (method, path, body) => run.api(admin, method, path, body);
  const envId = (await api("GET", "/environments")).body.environments[0].id;
  const base = run.base;

  // Something to look at: two containers and a stack to deploy.
  const label = ["--label", "rampart.e2e=1"];
  const loop = ["sh", "-c", "while true; do echo tick; sleep 2; done"];
  run.docker("run", "-d", "--name", "tour-web", ...label, "alpine:3.22", ...loop);
  run.docker("run", "-d", "--name", "tour-worker", ...label, "alpine:3.22", ...loop);
  const created = await api("POST", `/environments/${envId}/stacks`, {
    name: "tour",
    composeYaml: "services:\n  cache:\n    image: redis:7-alpine\n  web:\n    image: nginx:1.27-alpine\n",
  });
  run.must(created.status === 201, "stack tour created");
  const stackId = created.body.stack.id;

  const videoDir = join(run.opts.out, "video");
  const page = await run.signIn(ADMIN.email, { label: "tour", pageOptions: { motion: true, videoDir } });
  const nav = page.getByRole("navigation", { name: "Main" });
  const pill = page.getByRole("button", { name: /^Activity: / });

  // Sidebar indicator and route transitions ------------------------------------
  await sleep(BEAT);
  for (const name of ["Containers", "Stacks", "Images", "Volumes", "Networks", "Overview"]) {
    await nav.getByRole("link", { name, exact: true }).click();
    await sleep(BEAT);
  }
  run.check((await nav.locator("[aria-current=page]").innerText()).includes("Overview"), "sidebar: Overview is current");

  // Tab indicator ---------------------------------------------------------------
  await nav.getByRole("link", { name: "Containers", exact: true }).click();
  // The previous page stays mounted (hidden) until the next one commits.
  await page.waitForURL(/\/containers$/);
  await page.getByText("tour-web", { exact: true }).click();
  await page.waitForURL(/\/containers\/[^/]+$/);
  await sleep(BEAT);
  for (const tab of ["Logs", "Inspect", "Env", "Overview"]) {
    await page.getByRole("tab", { name: tab }).click();
    await sleep(700);
  }

  // Activity island: a pull, then a deploy on top of it ---------------------------
  const pull = await api("POST", `/environments/${envId}/images/pull`, { ref: "postgres:17-alpine" });
  run.must(pull.status === 202, "pull of postgres:17-alpine started");
  run.check(await until(() => pill.isVisible(), 20_000), "island: the pill appears for the pull");
  await sleep(BEAT);

  await page.goto(`${base}/env/${envId}/stacks/${stackId}`);
  await page.getByRole("button", { name: "Deploy", exact: true }).click();
  // Baseline warns about these images: the gate opens once its check has run; confirm it.
  const confirm = page.getByRole("dialog").getByRole("button", { name: /^Deploy anyway/ });
  await confirm.waitFor({ timeout: 30_000 }).then(
    async () => {
      await sleep(800);
      await confirm.click();
    },
    () => {},
  );
  const stackJob = async () => (await api("GET", `/environments/${envId}/stacks/${stackId}`)).body.stack.lastJob;
  run.check(await until(async () => (await stackJob()) !== null, 15_000), "the deploy started");

  // It follows you: leave the stack page.
  await nav.getByRole("link", { name: "Containers", exact: true }).click();
  await sleep(BEAT);

  // Open it: the pill grows into the panel with live output.
  await pill.click();
  const panel = page.getByRole("region", { name: "Activity" });
  run.check(await until(() => panel.isVisible(), 5_000), "island: opens into the panel");
  run.check(await until(() => page.getByRole("log").first().isVisible(), 5_000), "island: live output shown");
  run.check(await panel.getByText(/tour/).first().isVisible(), "island: lists the deploy next to the pull");
  await sleep(2500);
  const outputs = panel.getByRole("button", { name: /^Show output: / });
  // Jobs can finish and fold away meanwhile: switch output only if there is still another.
  if ((await outputs.count()) > 1 && (await outputs.nth(1).click({ timeout: 3_000 }).then(() => true, () => false))) await sleep(2000);
  await page.keyboard.press("Escape");
  run.check(await until(() => panel.isHidden(), 5_000), "island: Escape folds it back");
  run.check(await until(() => pill.evaluate((el) => el === document.activeElement), 3_000), "island: focus returns to the pill");

  // The "done" moment, then it folds away once everything has finished.
  run.check(
    await until(async () => /Activity: (Pulled|Deployed)/.test((await pill.getAttribute("aria-label").catch(() => "")) ?? ""), 180_000, 250),
    "island: shows the finished job",
  );
  run.check(await until(() => pill.isHidden(), 240_000, 500), "island: folds away when nothing is left");

  // A failed deploy here was once unexplained: its output is kept now, so print it.
  const job = await stackJob();
  if (job && job.status !== "succeeded") {
    const log = await api("GET", `/environments/${envId}/stacks/${stackId}/jobs/${job.id}`);
    console.log(`  deploy ${job.status} (exit code ${job.exitCode}); its kept output:`);
    for (const line of log.body?.lines ?? []) console.log(`    | ${line}`);
  }
  await sleep(BEAT);

  // Save the video under a stable name (Playwright writes it when the context closes).
  const video = page.video();
  await page.context().close();
  const out = join(run.opts.out, "motion-tour.webm");
  if (video) await rename(await video.path(), out);
  console.log(`  video: ${out}`);
}
