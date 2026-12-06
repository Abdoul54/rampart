// A crash in the middle of a deploy: the job's output is saved while it runs,
// so after the API is killed (SIGKILL, no shutdown) and started again, the
// stack keeps the output up to the last save, marked interrupted, with its
// audit row closed. While the API is down the open page says it is
// reconnecting, sends nothing that could fail (no 500 in the console), and
// clears the strip on its own when the API is back.
// Needs a fresh stack (--token) started by e2e/stack.sh:
// the flow runs `e2e/stack.sh crash-api`. The deploy pulls postgres, slow
// enough here to be killed mid-pull.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sleep, until } from "../lib.mjs";

const IMAGE = "postgres:17-alpine";
const STACK_SH = fileURLToPath(new URL("../stack.sh", import.meta.url));

/** @param {import("../lib.mjs").Run} run */
export default async function crashRecovery(run) {
  const page = await run.setupAdmin();
  const { base } = run;
  const api = (method, path, body) => run.api(page, method, path, body);
  const envId = (await api("GET", "/environments")).body.environments[0].id;

  const created = await api("POST", `/environments/${envId}/stacks`, { name: "crashy", composeYaml: `services:\n  db:\n    image: ${IMAGE}\n` });
  run.must(created.status === 201, "stack crashy created");
  const stackId = created.body.stack.id;
  const counts = (await api("POST", `/environments/${envId}/stacks/${stackId}/check`)).body.result.gate.counts;
  const dep = await api("POST", `/environments/${envId}/stacks/${stackId}/deploy`, { acknowledgedFindings: counts.blocking + counts.warning });
  run.must(dep.status === 202, "deploy started");
  const jobId = dep.body.job.id;
  const saved = async () => {
    const res = await api("GET", `/environments/${envId}/stacks/${stackId}/jobs/${jobId}`);
    return res.status === 200 ? res.body : null;
  };

  // While it runs, its output is already on disk (saved every few seconds).
  let before = null;
  run.must(
    await until(async () => {
      before = await saved();
      return before?.job.status !== "running" || before.lines.length >= 4;
    }, 120_000, 500),
    "the running deploy's output is saved as it goes",
  );
  run.must(before.job.status === "running", before.job.status === "running" ? "still running when killed" : `still running when killed: it ended first (${before.job.status}), the pull was too quick`);
  run.check(before.job.finishedAt === null, "a running job has no end yet");
  console.log(`  ..   ${before.lines.length} lines saved; killing the API`);

  // The crash: SIGKILL, no shutdown, then a new process on the same data.
  // Meanwhile the open page (the overview) shows the reconnecting strip.
  const errorsBefore = run.consoleErrors.length;
  const crash = new Promise((resolve, reject) =>
    execFile(STACK_SH, ["crash-api"], { timeout: 150_000 }, (error, stdout) => (error ? reject(error) : resolve(stdout))),
  );
  const strip = page.getByRole("status").filter({ hasText: "Reconnecting to Rampart" });
  run.check(await strip.waitFor({ timeout: 15_000 }).then(() => true, () => false), "the page says it is reconnecting");
  await run.shot(page, "00-reconnecting");
  process.stdout.write(String(await crash));
  run.must(await until(async () => (await api("GET", "/environments")).status === 200, 60_000, 1000), "the API is back, the session still valid");
  run.check(await strip.waitFor({ state: "hidden", timeout: 30_000 }).then(() => true, () => false), "the strip goes away on its own when the API is back");
  const outage = run.consoleErrors.slice(errorsBefore).filter((e) => /status of 5\d\d/.test(e));
  run.check(outage.length === 0, outage.length ? `no 5xx in the console while the API was down: ${outage.join("; ")}` : "no 5xx in the console while the API was down");

  const after = await saved();
  run.check(after?.job.status === "interrupted", `kept as interrupted (got ${after?.job.status})`);
  run.check(/Rampart stopped while this ran/.test(after?.job.error ?? ""), "says why it ends early");
  run.check(after?.job.finishedAt !== null, "ends at its last save");
  run.check((after?.lines.length ?? 0) >= before.lines.length, `keeps at least what was saved before the kill (${after?.lines.length} >= ${before.lines.length})`);
  run.check(after?.lines[0]?.startsWith("$ docker compose up") === true, "starting with the compose command");

  const finishedRow = (await run.audit(page)).find((e) => e.action === "stacks.job_finished" && e.metadata?.jobId === jobId);
  run.check(finishedRow?.metadata?.status === "interrupted", "audit: the deploy's trail is closed as interrupted");

  // The stack page shows it, and reads it.
  await page.goto(`${base}/env/${envId}/stacks/${stackId}`);
  run.check(await page.getByText(/Deploy(ing)? interrupted/i).first().waitFor({ timeout: 15_000 }).then(() => true, () => false), "stack: last deploy interrupted");
  await page.getByRole("button", { name: "View log", exact: true }).click();
  const log = page.getByRole("log", { name: "Operation output" });
  run.check(await log.getByText("The output ends here", { exact: false }).waitFor({ timeout: 10_000 }).then(() => true, () => false), "the log says where the output stops");
  await sleep(300);
  await run.shot(page, "01-interrupted-log");

  // Nothing stays locked: a new deploy starts.
  const again = await api("POST", `/environments/${envId}/stacks/${stackId}/deploy`, { acknowledgedFindings: counts.blocking + counts.warning });
  run.check(again.status === 202, `a new deploy starts after the crash (got ${again.status})`);
}
