import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { appendAuditRow } from "@rampart/db";
import type { Role } from "@rampart/shared";
import { afterEach, describe, expect, it } from "vitest";
import { waitFor } from "../../test/docker-frames.ts";
import { createHarness, errno, failingDocker, FakeEngine, onlineDocker } from "../../test/harness.ts";
import type { ComposeRunOptions } from "./compose.ts";
import { INTERRUPTED_BY_RESTART, StackJobLogs } from "./job-logs.ts";
import { recordInterruptedJobs } from "./service.ts";

const SOCK = "unix:///var/run/a.sock";
const OTHER = "unix:///var/run/b.sock";
const YAML = "services:\n  web:\n    image: nginx:1.27\n    env_file: .env\n  db:\n    image: postgres:17\n";
const ENV_TEXT = "API_TOKEN=tok-s3cret-99\n# comment\nexport DB_PASSWORD=pg-s3cret-42\n";

type Grant = { role: Role; env?: "a" | "b" };
const ROLES = { admin: [{ role: "admin" }], op: [{ role: "operator" }], viewer: [{ role: "viewer" }] } satisfies Record<string, Grant[]>;
const json = async (res: Response) => (await res.json()) as Record<string, any>;
const opened = <T extends { status: number }>(r: T) => {
  if (r.status !== 101) throw new Error(`expected an open socket, got ${r.status}`);
  return r as unknown as { json: any[]; closed: Promise<{ code: number; reason: string }> };
};

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (stops.length) await stops.pop()?.();
});

async function setup(users: Record<string, Grant[]> = ROLES) {
  const h = createHarness();
  const engine = new FakeEngine();
  h.docker.set(SOCK, onlineDocker({}, engine));
  h.docker.set(OTHER, onlineDocker({}, new FakeEngine()));
  const a = h.environments.create({ name: "alpha", endpoint: SOCK });
  const b = h.environments.create({ name: "bravo", endpoint: OTHER });
  const envs = { a: a.id, b: b.id };
  const cookie: Record<string, string> = {};
  for (const [name, grants] of Object.entries(users)) {
    await h.createUser(`${name}@example.com`, grants.map((g) => ({ role: g.role, ...(g.env ? { environmentId: envs[g.env] } : {}) })));
    cookie[name] = (await h.login(`${name}@example.com`)).cookie;
  }
  const base = `/api/environments/${a.id}/stacks`;

  // Compose's effect on Docker: `up` creates one container per service, `down` removes them.
  h.compose.handler = (opts: ComposeRunOptions) => {
    opts.onLine?.(`ran ${opts.args.join(" ")}`);
    if (opts.args[0] === "up") {
      for (const service of ["web", "db"]) {
        engine.add({ name: `${opts.project}-${service}-1`, image: "x", labels: { "com.docker.compose.project": opts.project, "com.docker.compose.service": service } });
      }
    }
    if (opts.args[0] === "down") {
      for (const [id, c] of engine.containers) if (c.spec.labels?.["com.docker.compose.project"] === opts.project) engine.containers.delete(id);
    }
    return { exitCode: 0 };
  };

  /** Deploys acknowledge the current pre-deploy findings unless a test sets acknowledgedFindings itself. */
  const req = async (who: string, path: string, init: { method?: string; json?: unknown } = {}) => {
    const deploy = /^\/([^/]+)\/(?:deploy|redeploy)$/.exec(path);
    const body = init.json as Record<string, unknown> | undefined;
    if (deploy?.[1] && body && !("acknowledgedFindings" in body)) {
      const row = (() => {
        try {
          return h.stacks.require(a.id, deploy[1]);
        } catch {
          return null;
        }
      })();
      if (row) {
        const check = await h.stacks.check(a.id, { name: row.name, composeYaml: row.composeYaml, env: row.envFile }, { stack: row });
        init = { ...init, json: { ...body, acknowledgedFindings: check.gate.counts.blocking + check.gate.counts.warning } };
      }
    }
    return h.request(h.app, `${base}${path}`, { ...init, cookie: cookie[who] });
  };
  const create = async (name = "shop", extra: Record<string, unknown> = {}) => {
    const res = await req("admin", "", { json: { name, composeYaml: YAML, ...extra } });
    if (res.status !== 201) throw new Error(`create ${res.status}: ${await res.text()}`);
    return (await json(res)).stack as { id: string; name: string };
  };
  const finished = async (id: string) => {
    await waitFor(() => h.stacks.jobs.latest(id)?.status !== "running", 3000, "job to finish");
    return h.stacks.jobs.latest(id);
  };
  return { h, engine, a, b, base, cookie, req, create, finished };
}

describe("stack permissions", () => {
  it("lets everyone read, operators run, and only admins change", async () => {
    const { req, create, finished } = await setup();
    const stack = await create();
    for (const who of ["admin", "op", "viewer"]) expect((await req(who, "")).status, who).toBe(200);

    // The compose file is for operators and admins; viewers see services and status.
    expect((await json(await req("viewer", `/${stack.id}`))).stack.composeYaml).toBeNull();
    expect((await json(await req("op", `/${stack.id}`))).stack.composeYaml).toBe(YAML);

    for (const who of ["op", "viewer"]) {
      expect((await req(who, "", { json: { name: "x", composeYaml: YAML } })).status, who).toBe(403);
      expect((await req(who, `/${stack.id}`, { method: "PUT", json: { composeYaml: YAML } })).status, who).toBe(403);
      expect((await req(who, `/${stack.id}/deploy`, { json: {} })).status, who).toBe(403);
      expect((await req(who, `/${stack.id}/down`, { json: { confirmName: "shop" } })).status, who).toBe(403);
      expect((await req(who, `/${stack.id}`, { method: "DELETE", json: { confirmName: "shop" } })).status, who).toBe(403);
      expect((await req(who, "/validate", { json: { composeYaml: YAML, name: "x" } })).status, who).toBe(403);
    }
    expect((await req("viewer", `/${stack.id}/pull`, { json: {} })).status).toBe(403);

    expect((await req("admin", `/${stack.id}/deploy`, { json: {} })).status).toBe(202);
    await finished(stack.id);
    for (const kind of ["redeploy", "pull", "stop", "start"]) {
      expect((await req("op", `/${stack.id}/${kind}`, { json: {} })).status, kind).toBe(202);
      await finished(stack.id);
    }
  });

  it("scopes grants to their environment", async () => {
    const { h, b, req } = await setup({ scoped: [{ role: "admin", env: "b" }] });
    expect((await req("scoped", "")).status).toBe(403);
    expect((await req("scoped", "", { json: { name: "x", composeYaml: YAML } })).status).toBe(403);
    const other = await h.request(h.app, `/api/environments/${b.id}/stacks`, { cookie: (await h.login("scoped@example.com")).cookie });
    expect(other.status).toBe(200);
  });
});

describe("creating and editing stacks", () => {
  it("validates names, the file (statically and with compose), and name clashes", async () => {
    const { h, engine, req, create } = await setup();
    expect((await req("admin", "", { json: { name: "Shop", composeYaml: YAML } })).status).toBe(400);
    expect((await req("admin", "", { json: { name: "-x", composeYaml: YAML } })).status).toBe(400);

    const built = await json(await req("admin", "", { json: { name: "app", composeYaml: "services:\n  app:\n    build: .\n" } }));
    expect(built.error.issues[0].message).toMatch(/^Line 3: services.app.build/);

    h.compose.handler = (opts) => {
      opts.onLine?.("services.web.ports contains an invalid type");
      return { exitCode: 15 };
    };
    const rejected = await req("admin", "", { json: { name: "app", composeYaml: YAML } });
    expect(rejected.status).toBe(400);
    expect((await json(rejected)).error.issues[0].message).toBe("services.web.ports contains an invalid type");
    // Validation ran in a throwaway folder with the stack's project name.
    expect(h.compose.runs.at(-1)).toMatchObject({ project: "app", args: ["config", "--quiet"], endpoint: SOCK });
    expect(existsSync(h.compose.runs.at(-1)?.dir ?? "/")).toBe(false);

    h.compose.handler = () => ({ exitCode: 0 });
    await create("shop");
    expect((await req("admin", "", { json: { name: "shop", composeYaml: YAML } })).status).toBe(409);
    engine.add({ name: "legacy-app-1", image: "x", labels: { "com.docker.compose.project": "legacy" } });
    const clash = await req("admin", "", { json: { name: "legacy", composeYaml: YAML } });
    expect(clash.status).toBe(409);
    expect((await json(clash)).error.message).toContain("outside Rampart");
  });

  it("validates without saving, using the stored .env for an existing stack", async () => {
    const { h, req, create } = await setup();
    const stack = await create("shop", { env: ENV_TEXT });
    const ok = await json(await req("admin", "/validate", { json: { composeYaml: YAML, stackId: stack.id } }));
    expect(ok.result).toEqual({ ok: true, services: ["web", "db"], warnings: [] });
    const dir = h.compose.runs.at(-1)?.dir ?? "";
    expect(h.compose.runs.at(-1)?.project).toBe("shop");
    expect(dir).not.toContain(stack.id);
    const bad = await json(await req("admin", "/validate", { json: { composeYaml: "services: {}\n", name: "new" } }));
    expect(bad.result.ok).toBe(false);
    expect(h.auditRows().filter((r) => r.action === "stacks.validate").map((r) => r.metadata.ok)).toEqual([true, false]);
  });

  it("keeps the .env write-only: names come back, values never do", async () => {
    const { h, req, create } = await setup();
    const stack = await create("shop", { env: ENV_TEXT });
    const detail = await json(await req("admin", `/${stack.id}`));
    expect(detail.stack.envNames).toEqual(["API_TOKEN", "DB_PASSWORD"]);
    const viewer = await json(await req("viewer", `/${stack.id}`));
    expect(viewer.stack.envNames).toEqual(["API_TOKEN", "DB_PASSWORD"]);

    // Omitted keeps it, a string replaces it, null removes it.
    await req("admin", `/${stack.id}`, { method: "PUT", json: { composeYaml: YAML } });
    expect((await json(await req("admin", `/${stack.id}`))).stack.envNames).toEqual(["API_TOKEN", "DB_PASSWORD"]);
    await req("admin", `/${stack.id}`, { method: "PUT", json: { composeYaml: YAML, env: "ONLY=1" } });
    expect((await json(await req("admin", `/${stack.id}`))).stack.envNames).toEqual(["ONLY"]);
    await req("admin", `/${stack.id}`, { method: "PUT", json: { composeYaml: YAML, env: null } });
    expect((await json(await req("admin", `/${stack.id}`))).stack.envNames).toEqual([]);

    const everything = JSON.stringify([detail, viewer, h.auditRows()]);
    expect(everything).not.toContain("tok-s3cret-99");
    expect(everything).not.toContain("pg-s3cret-42");
    expect(h.auditRows().filter((r) => r.action === "stacks.update").map((r) => r.metadata.envChanged)).toEqual([false, true, true]);
  });

  it("masks .env values that compose echoes back in validation errors, job output and job errors", async () => {
    const { h, req, create, finished } = await setup();
    const env = `${ENV_TEXT}DATABASE_URL=postgres://app:url-s3cret-7@db/app\nPORT=8080\n`;
    // Compose reports errors after interpolation: "invalid containerPort: <value>".
    let fail = false;
    h.compose.handler = (opts) => {
      opts.onLine?.("invalid containerPort: tok-s3cret-99 (from pg-s3cret-42) on 0.0.0.0:8080");
      opts.onLine?.("dial postgres://app:url-s3cret-7@db/app failed");
      return fail ? { exitCode: 1, error: "exited: pg-s3cret-42" } : { exitCode: 0 };
    };
    const stack = await create("shop", { env });
    fail = true;
    const bad = await json(await req("admin", "/validate", { json: { composeYaml: YAML, stackId: stack.id } }));
    expect(bad.result.ok).toBe(false);
    const put = await req("admin", `/${stack.id}`, { method: "PUT", json: { composeYaml: YAML } });
    expect(put.status).toBe(400);
    const putBody = await put.text();

    fail = true;
    await req("admin", `/${stack.id}/deploy`, { json: {} });
    const job = await finished(stack.id);
    expect(job?.status).toBe("failed");
    const output = h.stacks.jobs.subscribe(stack.id, () => {})?.backlog ?? [];
    expect(output).toContain("invalid containerPort: •••••• (from ••••••) on 0.0.0.0:8080");
    expect(output).toContain("dial •••••• failed");

    const everything = JSON.stringify([bad, putBody, output, job, h.auditRows()]);
    for (const secret of ["tok-s3cret-99", "pg-s3cret-42", "url-s3cret-7"]) expect(everything).not.toContain(secret);
    // Values that aren't secrets (PORT) stay readable, as in container env.
    expect(everything).toContain("0.0.0.0:8080");
  });
});

describe("compose jobs", () => {
  it("deploys in the background, writes the files privately, and audits start and finish", async () => {
    const { h, req, create, finished } = await setup();
    const stack = await create("shop", { env: ENV_TEXT });
    const res = await req("admin", `/${stack.id}/deploy`, { json: {} });
    expect(res.status).toBe(202);
    const { job } = await json(res);
    expect(job).toMatchObject({ kind: "deploy", status: "running", startedBy: "admin" });

    expect(await finished(stack.id)).toMatchObject({ id: job.id, status: "succeeded", exitCode: 0 });
    const run = h.compose.runs.at(-1);
    expect(run).toMatchObject({ endpoint: SOCK, project: "shop", args: ["up", "--detach", "--remove-orphans"], dir: join(h.stacksDir, stack.id) });
    expect(readFileSync(join(h.stacksDir, stack.id, "compose.yml"), "utf8")).toBe(YAML);
    expect(statSync(join(h.stacksDir, stack.id, ".env")).mode & 0o777).toBe(0o600);
    expect(statSync(join(h.stacksDir, stack.id)).mode & 0o777).toBe(0o700);

    const detail = (await json(await req("viewer", `/${stack.id}`))).stack;
    expect(detail).toMatchObject({ status: "running", containers: { running: 2, total: 2 }, changedSinceDeploy: false, lastJob: { status: "succeeded" } });
    expect(detail.deployedAt).not.toBeNull();
    expect(detail.serviceList.map((s: { name: string; containers: unknown[] }) => [s.name, s.containers.length])).toEqual([["web", 1], ["db", 1]]);

    const rows = h.auditRows().filter((r) => r.action.startsWith("stacks.deploy") || r.action === "stacks.job_finished");
    expect(rows.map((r) => [r.action, r.outcome, r.metadata.jobId])).toEqual([
      ["stacks.deploy", "success", job.id],
      ["stacks.job_finished", "success", job.id],
    ]);
    expect(rows[1]?.metadata).toMatchObject({ kind: "deploy", name: "shop", status: "succeeded" });
  });

  it("runs one job per stack, and refuses edits while one runs", async () => {
    const { h, req, create, finished } = await setup();
    const stack = await create();
    let release = () => {};
    h.compose.handler = () => new Promise((resolve) => (release = () => resolve({ exitCode: 0 })));
    expect((await req("admin", `/${stack.id}/deploy`, { json: {} })).status).toBe(202);
    expect((await req("admin", `/${stack.id}/pull`, { json: {} })).status).toBe(409);
    expect((await req("admin", `/${stack.id}`, { method: "PUT", json: { composeYaml: YAML } })).status).toBe(409);
    await waitFor(() => h.compose.jobRuns().length === 1, 3000, "compose to start");
    release();
    await finished(stack.id);
    expect((await req("admin", `/${stack.id}/pull`, { json: {} })).status).toBe(202);
  });

  it("lets operators redeploy only what an admin deployed", async () => {
    const { h, req, create, finished } = await setup();
    const stack = await create();
    const never = await req("op", `/${stack.id}/redeploy`, { json: {} });
    expect(never.status).toBe(409);
    expect((await json(never)).error.message).toContain("hasn't been deployed");

    await req("admin", `/${stack.id}/deploy`, { json: {} });
    await finished(stack.id);
    await req("admin", `/${stack.id}`, { method: "PUT", json: { composeYaml: `${YAML}  cache:\n    image: redis:7\n` } });
    expect((await json(await req("op", `/${stack.id}`))).stack.changedSinceDeploy).toBe(true);
    const changed = await req("op", `/${stack.id}/redeploy`, { json: {} });
    expect(changed.status).toBe(409);
    expect((await json(changed)).error.message).toContain("changed since the last deploy");

    // A changed .env counts as a change too.
    await req("admin", `/${stack.id}/deploy`, { json: {} });
    await finished(stack.id);
    expect((await req("op", `/${stack.id}/redeploy`, { json: {} })).status).toBe(202);
    await finished(stack.id);
    expect(h.compose.jobRuns().slice(-2)).toEqual(["pull", "up --detach --remove-orphans"]);
    await req("admin", `/${stack.id}`, { method: "PUT", json: { composeYaml: `${YAML}  cache:\n    image: redis:7\n`, env: "X=1" } });
    expect((await req("op", `/${stack.id}/redeploy`, { json: {} })).status).toBe(409);
  });

  it("records failures without marking the stack deployed", async () => {
    const { h, req, create, finished } = await setup();
    const stack = await create();
    h.compose.handler = (opts) => {
      if (opts.args[0] === "config") return { exitCode: 0 };
      opts.onLine?.("Error response from daemon: pull access denied");
      return { exitCode: 1 };
    };
    await req("admin", `/${stack.id}/deploy`, { json: {} });
    expect(await finished(stack.id)).toMatchObject({ status: "failed", exitCode: 1 });
    expect((await json(await req("admin", `/${stack.id}`))).stack.deployedAt).toBeNull();
    expect(h.auditRows().at(-1)).toMatchObject({ action: "stacks.job_finished", outcome: "error", metadata: { status: "failed" } });
  });

  it("needs force to stop, redeploy or bring down a stack that runs Rampart", async () => {
    const { engine, req, create, finished } = await setup();
    const stack = await create("rampart");
    await req("admin", `/${stack.id}/deploy`, { json: {} });
    await finished(stack.id);
    engine.add({ name: "rampart-app-1", image: "rampart", labels: { "com.docker.compose.project": "rampart", "rampart.self": "true" } });
    expect((await json(await req("admin", `/${stack.id}`))).stack.containsSelf).toBe(true);

    for (const [kind, body] of [["stop", {}], ["redeploy", {}], ["down", { confirmName: "rampart" }]] as const) {
      const res = await req("admin", `/${stack.id}/${kind}`, { json: body });
      expect(res.status, kind).toBe(409);
      expect((await json(res)).error.message).toContain("runs Rampart itself");
    }
    expect((await req("admin", `/${stack.id}/start`, { json: {} })).status).toBe(202);
    await finished(stack.id);
    expect((await req("admin", `/${stack.id}/stop`, { json: { force: true } })).status).toBe(202);
  });

  it("brings a stack down only with its name, keeping volumes unless asked, then allows delete", async () => {
    const { h, req, create, finished } = await setup();
    const stack = await create();
    await req("admin", `/${stack.id}/deploy`, { json: {} });
    await finished(stack.id);

    expect((await req("admin", `/${stack.id}`, { method: "DELETE", json: { confirmName: "shop" } })).status).toBe(409);
    expect((await req("admin", `/${stack.id}/down`, { json: { confirmName: "nope" } })).status).toBe(400);
    expect((await req("admin", `/${stack.id}/down`, { json: { confirmName: "shop" } })).status).toBe(202);
    await finished(stack.id);
    expect(h.compose.jobRuns().at(-1)).toBe("down --remove-orphans");
    expect((await json(await req("admin", `/${stack.id}`))).stack.status).toBe("down");

    await req("admin", `/${stack.id}/deploy`, { json: {} });
    await finished(stack.id);
    await req("admin", `/${stack.id}/down`, { json: { confirmName: "shop", removeVolumes: true } });
    await finished(stack.id);
    expect(h.compose.jobRuns().at(-1)).toBe("down --remove-orphans --volumes");
    const downs = h.auditRows().filter((r) => r.action === "stacks.down");
    expect(downs.map((r) => [r.outcome, r.metadata.removeVolumes])).toEqual([["error", false], ["success", false], ["success", true]]);

    expect((await req("admin", `/${stack.id}`, { method: "DELETE", json: { confirmName: "SHOP" } })).status).toBe(400);
    expect((await req("admin", `/${stack.id}`, { method: "DELETE", json: { confirmName: "shop" } })).status).toBe(200);
    expect(existsSync(join(h.stacksDir, stack.id))).toBe(false);
    expect((await req("admin", `/${stack.id}`)).status).toBe(404);
  });
});

describe("kept job output", () => {
  it("keeps a failed deploy's output, scrubbed, for operators, after the job and a restart", async () => {
    const { h, req, create, finished } = await setup();
    const stack = await create("shop", { env: ENV_TEXT });
    h.compose.handler = (opts) => {
      if (opts.args[0] === "config") return { exitCode: 0 };
      opts.onLine?.("a1b2c3d4e5f6 Downloading 1.0MB");
      opts.onLine?.("a1b2c3d4e5f6 Downloading 2.0MB");
      opts.onLine?.("a1b2c3d4e5f6 Downloading 3.0MB");
      opts.onLine?.("Error response from daemon: toomanyrequests (token tok-s3cret-99)");
      return { exitCode: 1 };
    };
    const { job } = await json(await req("admin", `/${stack.id}/deploy`, { json: {} }));
    await finished(stack.id);

    const list = await req("op", `/${stack.id}/jobs`);
    expect(list.status).toBe(200);
    expect((await json(list)).jobs).toEqual([expect.objectContaining({ id: job.id, kind: "deploy", status: "failed", exitCode: 1, droppedLines: 0 })]);
    const log = await json(await req("op", `/${stack.id}/jobs/${job.id}`));
    // Progress ticks of one layer fold into the latest; the secret is masked.
    expect(log.lines).toEqual([
      "$ docker compose up --detach --remove-orphans",
      "a1b2c3d4e5f6 Downloading 3.0MB",
      "Error response from daemon: toomanyrequests (token ••••••)",
    ]);
    expect(JSON.stringify(log)).not.toContain("tok-s3cret-99");

    // Viewers see that it failed, not the output.
    expect((await req("viewer", `/${stack.id}/jobs`)).status).toBe(403);
    expect((await req("viewer", `/${stack.id}/jobs/${job.id}`)).status).toBe(403);
    expect((await json(await req("viewer", `/${stack.id}`))).stack).toMatchObject({ lastJob: { status: "failed" }, lastDeploy: null });
    expect((await json(await req("op", `/${stack.id}`))).stack.lastDeploy).toMatchObject({ id: job.id, status: "failed", exitCode: 1 });
    expect((await req("op", `/${stack.id}/jobs/nope`)).status).toBe(404);

    // After a restart nothing is in memory: the kept log is the last operation.
    h.stacks.jobs.forget(stack.id);
    expect((await json(await req("op", `/${stack.id}`))).stack.lastJob).toMatchObject({ id: job.id, status: "failed" });
  });

  it("saves the output while the job runs, so a crash keeps it up to the last save, marked interrupted", async () => {
    const { h, req, create } = await setup();
    const stack = await create();
    let release: () => void = () => {};
    h.compose.handler = (opts) => {
      if (opts.args[0] === "config") return { exitCode: 0 };
      opts.onLine?.(" web Pulling");
      opts.onLine?.("a1b2c3d4e5f6 Downloading 12.0MB");
      // Never ends on its own: the process "dies" here.
      return new Promise((resolve) => {
        release = () => resolve({ exitCode: 0 });
      });
    };
    const { job } = await json(await req("admin", `/${stack.id}/deploy`, { json: {} }));
    const saved = async () => {
      const res = await req("op", `/${stack.id}/jobs/${job.id}`);
      return res.status === 200 ? json(res) : null;
    };
    let running = await saved();
    for (let i = 0; i < 100 && running?.lines.length !== 3; i++) {
      await new Promise((r) => setTimeout(r, 20));
      running = await saved();
    }
    expect(running?.lines).toHaveLength(3);
    expect(running?.job).toMatchObject({ status: "running", finishedAt: null });
    // A running job is followed live: "last deploy" stays the last finished one.
    expect((await json(await req("op", `/${stack.id}`))).stack).toMatchObject({ lastJob: { id: job.id, status: "running" }, lastDeploy: null });

    // The next start finds it still "running": its process is gone.
    expect(recordInterruptedJobs(h.db)).toBe(1);
    const log = await saved();
    expect(log?.job).toMatchObject({ id: job.id, status: "interrupted", error: INTERRUPTED_BY_RESTART, finishedAt: expect.any(String) });
    expect(log?.lines).toEqual(["$ docker compose up --detach --remove-orphans", " web Pulling", "a1b2c3d4e5f6 Downloading 12.0MB"]);
    expect(h.auditRows().at(-1)).toMatchObject({ action: "stacks.job_finished", metadata: { jobId: job.id, status: "interrupted" } });
    h.stacks.jobs.forget(stack.id);
    expect((await json(await req("op", `/${stack.id}`))).stack.lastDeploy).toMatchObject({ id: job.id, status: "interrupted" });
    expect(recordInterruptedJobs(h.db)).toBe(0);
    release();
  });

  it("keeps the last few per stack, caps each one's size from the start, and goes with the stack", async () => {
    const { h, a, req, create, finished } = await setup();
    const logs = new StackJobLogs(h.db, { perStack: 3, maxBytes: 64 });
    const stack = await create();
    const row = h.stacks.require(a.id, stack.id);
    const at = (i: number) => new Date(Date.UTC(2026, 11, 1, 12, i)).toISOString();
    for (let i = 0; i < 5; i++) {
      const lines = Array.from({ length: 10 }, (_, n) => `job ${i} line ${n}`);
      logs.save(row, { id: `j${i}`, kind: "pull", status: "succeeded", startedAt: at(i), finishedAt: at(i), exitCode: 0, startedBy: null, error: null }, { lines, dropped: 2 });
    }
    expect(logs.list(stack.id).map((j) => j.id)).toEqual(["j4", "j3", "j2"]);
    const last = logs.get(stack.id, "j4");
    // 64 bytes keep the last 4 lines ("job 4 line 9\n" is 15 bytes); the 2 the runner dropped count too.
    expect(last?.lines).toEqual(["job 4 line 6", "job 4 line 7", "job 4 line 8", "job 4 line 9"]);
    expect(last?.job).toMatchObject({ lineCount: 4, droppedLines: 2 + 6 });

    // Deleting the stack removes its logs.
    await req("admin", `/${stack.id}/deploy`, { json: {} });
    await finished(stack.id);
    await req("admin", `/${stack.id}/down`, { json: { confirmName: "shop" } });
    await finished(stack.id);
    expect((await req("admin", `/${stack.id}`, { method: "DELETE", json: { confirmName: "shop" } })).status).toBe(200);
    expect(logs.list(stack.id)).toEqual([]);
  });
});

describe("stack list", () => {
  it("shows managed stacks with live status and other compose projects as unmanaged", async () => {
    const { engine, req, create } = await setup();
    await create("shop");
    engine.add({ name: "legacy-a-1", image: "x", labels: { "com.docker.compose.project": "legacy" } });
    engine.add({ name: "legacy-b-1", image: "x", state: "exited", labels: { "com.docker.compose.project": "legacy" } });
    engine.add({ name: "loose", image: "x" });
    const list = await json(await req("viewer", ""));
    expect(list.stacks.map((s: { name: string; status: string }) => [s.name, s.status])).toEqual([["shop", "down"]]);
    expect(list.unmanaged).toEqual([{ name: "legacy", status: "partial", containers: { running: 1, total: 2 }, containsSelf: false }]);
    expect(list.compose).toEqual({ available: true, version: "2.40.0" });
    expect(list.dockerAvailable).toBe(true);
  });

  it("still lists stacks when Docker is unreachable", async () => {
    const { h, req, create, a } = await setup();
    await create("shop");
    h.docker.set(SOCK, failingDocker(errno("ECONNREFUSED")));
    h.clients.forget(a.id);
    const list = await json(await req("admin", ""));
    expect(list.dockerAvailable).toBe(false);
    expect(list.stacks[0]).toMatchObject({ name: "shop", status: "unknown" });
  });

  it("refuses jobs when docker compose isn't installed, but still saves valid files", async () => {
    const { h, req, create } = await setup();
    h.compose.installed = null;
    const stack = await create("shop");
    expect(h.compose.runs).toEqual([]); // no compose validation without compose
    const res = await req("admin", `/${stack.id}/deploy`, { json: {} });
    expect(res.status).toBe(503);
    expect((await json(res)).error.message).toContain("docker compose isn't installed");
  });
});

describe("job output socket", () => {
  it("streams the backlog, live lines and the result, for operators only", async () => {
    const { h, req, create, cookie, a } = await setup();
    const server = await h.listen();
    stops.push(server.close);
    const stack = await create();
    const url = `${server.ws}/ws/environments/${a.id}/stacks/${stack.id}/output`;
    expect((await h.openSocket(url, { cookie: cookie.admin })).status).toBe(404); // no job yet

    let release = () => {};
    h.compose.handler = (opts) => {
      opts.onLine?.("Pulling web");
      return new Promise((resolve) => {
        release = () => {
          opts.onLine?.("Started web");
          resolve({ exitCode: 0 });
        };
      });
    };
    await req("admin", `/${stack.id}/deploy`, { json: {} });
    await waitFor(() => h.compose.jobRuns().length === 1, 3000, "compose to start");

    expect((await h.openSocket(url, { cookie: cookie.viewer })).status).toBe(403);
    expect((await h.openSocket(url, { cookie: cookie.op, origin: "https://evil.example" })).status).toBe(403);
    const s = opened(await h.openSocket(url, { cookie: cookie.op }));
    await waitFor(() => s.json.some((m) => m.type === "lines"), 3000, "backlog");
    release();
    const closed = await s.closed;
    expect(closed.code).toBe(1000);
    expect(s.json[0]).toMatchObject({ type: "job", job: { kind: "deploy", status: "running" } });
    const lines = s.json.filter((m) => m.type === "lines").flatMap((m) => m.lines);
    expect(lines).toEqual(["$ docker compose up --detach --remove-orphans", "Pulling web", "Started web"]);
    expect(s.json.at(-1)).toMatchObject({ type: "finished", job: { status: "succeeded" } });

    // A finished job replays and closes straight away.
    const again = opened(await h.openSocket(url, { cookie: cookie.op }));
    await again.closed;
    expect(again.json.map((m) => m.type)).toEqual(["job", "lines", "finished"]);
  });
});

describe("interrupted jobs", () => {
  it("marks running jobs interrupted on shutdown, and closes the trail of jobs a crash cut short", async () => {
    const { h, req, create, finished, a } = await setup();
    const stack = await create();
    h.compose.handler = (opts) =>
      new Promise((resolve) => opts.signal?.addEventListener("abort", () => resolve({ exitCode: null, error: "Stopped" })));
    await req("admin", `/${stack.id}/deploy`, { json: {} });
    await waitFor(() => h.compose.jobRuns().length === 1, 3000, "compose to start");
    h.stacks.jobs.abortAll();
    expect(await finished(stack.id)).toMatchObject({ status: "interrupted" });

    // A start row whose process died with the API.
    appendAuditRow(h.db, {
      action: "stacks.pull",
      userId: null,
      targetType: "stack",
      targetRef: stack.id,
      envId: a.id,
      ip: null,
      metadata: { status: 202, jobId: "11111111-1111-4111-8111-111111111111", name: "shop" },
    });
    expect(recordInterruptedJobs(h.db)).toBe(1);
    expect(h.auditRows().at(-1)).toMatchObject({
      action: "stacks.job_finished",
      outcome: "error",
      metadata: { jobId: "11111111-1111-4111-8111-111111111111", kind: "pull", status: "interrupted" },
    });
    expect(recordInterruptedJobs(h.db)).toBe(0);
  });
});
