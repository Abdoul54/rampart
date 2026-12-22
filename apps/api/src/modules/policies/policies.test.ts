import { policyToYaml, STRICT } from "@rampart/policy";
import type { Role } from "@rampart/shared";
import { describe, expect, it, vi } from "vitest";
import { waitFor } from "../../test/docker-frames.ts";
import { createHarness, type FakeContainerSpec, FakeEngine, onlineDocker } from "../../test/harness.ts";
import type { ComposeRunOptions } from "../stacks/compose.ts";

// Integration suite: each test signs in 5 users (real scrypt, ~100 ms of CPU each)
// and drives a fake Docker engine. That is fine alone, but exceeds vitest's 5 s
// default when turbo runs lint and type-checks alongside. Only this file is raised.
vi.setConfig({ testTimeout: 15_000 });

const SOCK = "unix:///var/run/a.sock";
const OTHER = "unix:///var/run/b.sock";
const PRIVILEGED = "services:\n  web:\n    image: nginx:1.27\n    privileged: true\n";
const CLEAN = "services:\n  web:\n    image: nginx:1.27\n";
const json = async (res: Response) => (await res.json()) as Record<string, any>;

type Grant = { role: Role; env?: "a" | "b" };
const USERS: Record<string, Grant[]> = {
  admin: [{ role: "admin" }],
  op: [{ role: "operator" }],
  viewer: [{ role: "viewer" }],
  aAdmin: [{ role: "admin", env: "a" }],
  bAdmin: [{ role: "admin", env: "b" }],
};

/** A container that passes every rule. */
const HARDENED: Omit<FakeContainerSpec, "name"> = {
  image: "nginx:1.27",
  user: "1000",
  healthcheck: ["CMD", "true"],
  hostConfig: { Memory: 268_435_456, NanoCpus: 500_000_000, ReadonlyRootfs: true, SecurityOpt: ["no-new-privileges:true"] },
};
const compose = (project: string, service: string) => ({ "com.docker.compose.project": project, "com.docker.compose.service": service });

async function setup(opts: { selfContainerId?: string; endpoint?: string } = {}) {
  const h = createHarness(opts.selfContainerId ? { selfContainerId: opts.selfContainerId } : {});
  const engine = new FakeEngine();
  const endpoint = opts.endpoint ?? SOCK;
  h.docker.set(endpoint, onlineDocker({}, engine));
  h.docker.set(OTHER, onlineDocker({}, new FakeEngine()));
  const a = h.environments.create({ name: "alpha", endpoint });
  const b = h.environments.create({ name: "bravo", endpoint: OTHER });
  const envs = { a: a.id, b: b.id };
  const cookie: Record<string, string> = {};
  const ids: Record<string, string> = {};
  for (const [name, grants] of Object.entries(USERS)) {
    ids[name] = (await h.createUser(`${name}@example.com`, grants.map((g) => ({ role: g.role, ...(g.env ? { environmentId: envs[g.env] } : {}) })))).id;
    cookie[name] = (await h.login(`${name}@example.com`)).cookie;
  }
  h.compose.handler = (o: ComposeRunOptions) => {
    // Always a privileged web container, like PRIVILEGED (only the accept test evaluates it after deploy).
    if (o.args[0] === "up") engine.add({ name: `${o.project}-web-1`, image: "nginx:1.27", privileged: true, labels: compose(o.project, "web") });
    return { exitCode: 0 };
  };
  const api = (who: string, path: string, init: { method?: string; json?: unknown } = {}) => h.request(h.app, `/api${path}`, { ...init, cookie: cookie[who] });
  const stackBase = `/environments/${a.id}/stacks`;
  const create = async (yaml = PRIVILEGED, name = "shop") => {
    const res = await api("admin", stackBase, { json: { name, composeYaml: yaml } });
    if (res.status !== 201) throw new Error(`create ${res.status}: ${await res.text()}`);
    return (await json(res)).stack as { id: string; name: string };
  };
  const check = async (id: string) => (await json(await api("admin", `${stackBase}/${id}/check`, { method: "POST" }))).result as Record<string, any>;
  /** Deploy (or redeploy) as `who`, acknowledging what the gate shows unless the body says otherwise. */
  const deploy = async (who: string, id: string, body: Record<string, unknown> = {}, kind: "deploy" | "redeploy" = "deploy") => {
    const result = await check(id);
    const acknowledgedFindings = result.gate.counts.blocking + result.gate.counts.warning;
    return api(who, `${stackBase}/${id}/${kind}`, { json: { acknowledgedFindings, ...body } });
  };
  const finished = async (id: string) => {
    await waitFor(() => h.stacks.jobs.latest(id)?.status !== "running", 3000, "job to finish");
    return h.stacks.jobs.latest(id);
  };
  const assignEnv = async (policyId: string, reason?: string, who = "admin") =>
    api(who, `/environments/${a.id}/policy`, { method: "PUT", json: { policyId, ...(reason ? { reason } : {}) } });
  const stackPolicy = async (id: string) => (await json(await api("viewer", `${stackBase}/${id}/policy`))) as { state: Record<string, any>; history: Record<string, any>[] };
  const findings = async () => (await json(await api("admin", `/environments/${a.id}/posture/findings`))).findings as Record<string, any>[];
  return { h, engine, a, b, ids, api, stackBase, create, check, deploy, finished, assignEnv, stackPolicy, findings };
}

/** The newest audit row that matches (rows come oldest first). */
const last = <T,>(rows: T[], match: (r: T) => boolean): T | undefined => rows.filter(match).at(-1);

const REASON = "Vendor appliance needs it until the Q1 upgrade lands";

describe("policies API", () => {
  it("everyone signed in reads policies; only a global admin writes them; built-ins are read-only", async () => {
    const { h, api } = await setup();
    const list = await json(await api("viewer", "/policies"));
    expect(list.policies.map((p: { id: string; builtIn: boolean }) => [p.id, p.builtIn])).toEqual([
      ["baseline", true],
      ["strict", true],
    ]);
    const body = { ...STRICT, name: "strict-plus", rules: { "RP-C013": "block" } };
    expect((await api("op", "/policies", { json: body })).status).toBe(403);
    // An admin of one environment can't write policies: a policy can apply to every environment.
    expect((await api("aAdmin", "/policies", { json: body })).status).toBe(403);
    const created = await api("admin", "/policies", { json: body });
    expect(created.status).toBe(201);
    expect((await json(created)).policy).toMatchObject({ name: "strict-plus", builtIn: false, mode: "block" });
    expect((await api("admin", "/policies/strict", { method: "PUT", json: body })).status).toBe(403);
    expect((await api("admin", "/policies/baseline", { method: "DELETE", json: { confirmName: "baseline" } })).status).toBe(403);
    expect((await api("admin", "/policies", { json: { ...body, name: "strict" } })).status).toBe(409);
    expect((await api("admin", "/policies", { json: { ...body, name: "other", rules: { "RP-C999": "block" } } })).status).toBe(400);
    const audit = h.auditRows().filter((r) => r.action === "policies.create");
    expect(audit.map((r) => r.outcome)).toEqual(["denied", "denied", "success", "error", "error"]);
  });

  it("exports YAML the importer reads back; a bad file is refused with every problem", async () => {
    const { api } = await setup();
    const exported = await api("viewer", "/policies/strict/export");
    expect(exported.headers.get("content-type")).toMatch(/yaml/);
    const yaml = await exported.text();
    expect(yaml).toBe(policyToYaml(STRICT));
    const imported = await api("admin", "/policies/import", { json: { yaml: yaml.replace("name: strict", "name: strict-copy") } });
    expect(imported.status).toBe(201);
    expect((await json(imported)).policy.spec).toEqual({ ...STRICT, name: "strict-copy" });
    expect((await api("admin", "/policies/import", { json: { yaml: yaml.replace("name: strict", "name: strict-copy") } })).status).toBe(409);
    const bad = await api("admin", "/policies/import", { json: { yaml: "apiVersion: rampart/v9\nkind: Policy\nname: x\nmode: never\n" } });
    expect(bad.status).toBe(400);
    expect((await json(bad)).error.issues.map((i: { message: string }) => i.message)).toEqual(['apiVersion must be "rampart/v1"', "mode must be one of: warn, block"]);
  });

  it("deleting needs the name, and is refused while the policy is assigned", async () => {
    const { api, a, assignEnv } = await setup();
    const { policy } = await json(await api("admin", "/policies", { json: { ...STRICT, name: "tight" } }));
    expect((await assignEnv(policy.id)).status).toBe(200);
    const assigned = await api("admin", `/policies/${policy.id}`, { method: "DELETE", json: { confirmName: "tight" } });
    expect(assigned.status).toBe(409);
    expect((await json(assigned)).error.message).toContain("environment alpha");
    expect((await json(await api("admin", `/policies/${policy.id}`))).policy.assignedTo.environments).toEqual([{ id: a.id, name: "alpha" }]);
    expect((await assignEnv("strict")).status).toBe(200);
    expect((await api("admin", `/policies/${policy.id}`, { method: "DELETE", json: { confirmName: "nope" } })).status).toBe(400);
    expect((await api("admin", `/policies/${policy.id}`, { method: "DELETE", json: { confirmName: "tight" } })).status).toBe(200);
  });
});

describe("environment policy", () => {
  it("environment admins assign it; a weaker one needs a reason, kept in the audit log", async () => {
    const { h, api, a, assignEnv } = await setup();
    expect((await json(await api("viewer", `/environments/${a.id}/policy`))).policy).toMatchObject({ id: "baseline", mode: "warn" });
    expect((await assignEnv("strict", undefined, "op")).status).toBe(403);
    expect((await assignEnv("strict", undefined, "bAdmin")).status).toBe(403);
    expect((await assignEnv("strict", undefined, "aAdmin")).status).toBe(200);
    const weaker = await assignEnv("baseline", undefined, "aAdmin");
    expect(weaker.status).toBe(409);
    expect((await json(weaker)).error.issues).toContainEqual({ path: "weaker", message: "RP-C001 critical: block → warn" });
    expect((await assignEnv("baseline", "too short", "aAdmin")).status).toBe(400);
    expect((await assignEnv("baseline", REASON, "aAdmin")).status).toBe(200);
    const row = last(h.auditRows(), (r) => r.action === "policies.assign" && r.outcome === "success");
    expect(row?.metadata).toMatchObject({ from: "strict", to: "baseline", reason: REASON });
    expect((row?.metadata as { weakened: string[] }).weakened.length).toBeGreaterThan(0);
  });
});

describe("the gate on deploy", () => {
  it("block mode stops a deploy and lists what failed and how to fix each one", async () => {
    const { h, create, deploy, assignEnv } = await setup();
    await assignEnv("strict");
    const stack = await create();
    const res = await deploy("admin", stack.id);
    expect(res.status).toBe(409);
    const body = await json(res);
    expect(body.error.code).toBe("policy_blocked");
    expect(body.error.message).toBe("Blocked by policy strict: 1 blocking finding. Fix them, accept the risk, or override with a reason.");
    expect(body.error.issues).toEqual([{ path: "web/RP-C001", message: expect.stringMatching(/^Privileged container: .+\. Fix: .+/) }]);
    expect(h.compose.jobRuns()).toEqual([]);
    const row = last(h.auditRows(), (r) => r.action === "stacks.deploy");
    expect(row?.outcome).toBe("error");
    expect(row?.metadata).toMatchObject({ gate: { policy: "strict", mode: "block", blocking: ["finding:shop/web:RP-C001"] } });
  });

  it("baseline still deploys anything that was acknowledged (nothing changes on upgrade)", async () => {
    const { create, deploy, finished } = await setup();
    const stack = await create();
    expect((await deploy("admin", stack.id)).status).toBe(202);
    expect((await finished(stack.id))?.status).toBe("succeeded");
  });

  it("break-glass: an admin deploys past a block with a reason; it's audited and shown until the next clean deploy", async () => {
    const { h, api, stackBase, a, create, check, deploy, finished, assignEnv, stackPolicy } = await setup();
    await assignEnv("strict");
    const stack = await create();
    const keys = (await check(stack.id)).gate.items.filter((i: { status: string }) => i.status === "blocking").map((i: { key: string }) => i.key);
    const res = await deploy("admin", stack.id, { override: { reason: REASON, blockingKeys: keys } });
    expect(res.status).toBe(202);
    expect((await finished(stack.id))?.status).toBe("succeeded");

    const row = last(h.auditRows(), (r) => r.action === "stacks.deploy");
    expect(row?.metadata).toMatchObject({ override: { reason: REASON, blocking: ["finding:shop/web:RP-C001"] } });
    const { state, history } = await stackPolicy(stack.id);
    expect(state.deployOverride).toMatchObject({ kind: "deploy", reason: REASON, policyName: "strict", by: { name: expect.any(String) } });
    expect(state.deployOverride.items.map((i: { key: string }) => i.key)).toEqual(keys);
    expect(history).toHaveLength(1);
    const list = await json(await api("viewer", stackBase));
    expect(list.stacks[0]).toMatchObject({ name: "shop", policy: "strict", overridden: true });
    expect((await json(await api("viewer", `${stackBase}/${stack.id}`))).stack.policyState.deployOverride.reason).toBe(REASON);

    // Fixed and deployed clean: the banner goes; the record stays.
    expect((await api("admin", `${stackBase}/${stack.id}`, { method: "PUT", json: { composeYaml: "services:\n  web:\n    image: nginx:1.27\n    user: \"1000\"\n" } })).status).toBe(200);
    expect((await deploy("admin", stack.id)).status).toBe(202);
    await finished(stack.id);
    const after = await stackPolicy(stack.id);
    expect(after.state.deployOverride).toBeNull();
    expect(after.history).toHaveLength(1);
    expect(h.db.$client.prepare("SELECT count(*) AS n FROM policy_overrides WHERE environment_id = ?").get(a.id)).toEqual({ n: 1 });
  });

  it("an override must name exactly the blocking items shown, with a real reason, and only when something blocks", async () => {
    const { create, deploy, assignEnv } = await setup();
    await assignEnv("strict");
    const stack = await create();
    const stale = await deploy("admin", stack.id, { override: { reason: REASON, blockingKeys: ["finding:shop/web:RP-C003"] } });
    expect(stale.status).toBe(409);
    expect((await json(stale)).error.message).toMatch(/changed since you reviewed them/);
    expect((await deploy("admin", stack.id, { override: { reason: "because", blockingKeys: ["finding:shop/web:RP-C001"] } })).status).toBe(400);
    const clean = await create(CLEAN, "clean");
    const needless = await deploy("admin", clean.id, { override: { reason: REASON, blockingKeys: ["finding:clean/web:RP-C001"] } });
    expect(needless.status).toBe(409);
    expect((await json(needless)).error.message).toMatch(/Nothing blocks this deploy/);
  });

  it("operators are told to ask an admin, and can't override", async () => {
    const { create, deploy, finished, assignEnv } = await setup();
    const stack = await create();
    expect((await deploy("admin", stack.id)).status).toBe(202);
    await finished(stack.id);
    await assignEnv("strict");
    const res = await deploy("op", stack.id, {}, "redeploy");
    expect(res.status).toBe(409);
    expect((await json(res)).error.message).toMatch(/ask an admin to accept the risk or override/);
    const forced = await deploy("op", stack.id, { override: { reason: REASON, blockingKeys: ["finding:shop/web:RP-C001"] } }, "redeploy");
    expect(forced.status).toBe(403);
  });

  it("an accepted finding doesn't block: accept it from the gate, before the container ever ran", async () => {
    const { h, a, api, stackBase, create, deploy, finished, assignEnv, findings } = await setup();
    await assignEnv("strict");
    const stack = await create();
    const accept = (who: string, body: Record<string, unknown>) => api(who, `${stackBase}/${stack.id}/gate/accept`, { json: { days: 30, reason: REASON, ...body } });
    expect((await accept("op", { ruleId: "RP-C001", service: "web" })).status).toBe(403);
    expect((await accept("admin", { ruleId: "RP-C003", service: "web" })).status).toBe(404);
    const accepted = await accept("admin", { ruleId: "RP-C001", service: "web" });
    expect(accepted.status).toBe(200);
    expect((await json(accepted)).finding).toMatchObject({ ruleId: "RP-C001", subject: "shop/web", status: "accepted", reason: REASON });
    expect(last(h.auditRows(), (r) => r.action === "posture.accept")?.metadata).toMatchObject({ planned: true, subject: "shop/web" });

    expect((await deploy("admin", stack.id)).status).toBe(202);
    await finished(stack.id);
    // Once it runs, the evaluator keeps the acceptance (same subject).
    await h.evaluator.evaluate(a.id);
    expect((await findings()).find((f) => f.ruleId === "RP-C001")).toMatchObject({ status: "accepted", violatesPolicy: null });
  });

  it("strict warns about images that aren't scanned yet; a policy can block them", async () => {
    const { api, create, check, assignEnv } = await setup();
    await assignEnv("strict");
    const stack = await create(CLEAN, "clean");
    const items = (await check(stack.id)).gate.items as { kind: string; status: string; image: string | null }[];
    expect(items.filter((i) => i.kind === "unscanned")).toEqual([expect.objectContaining({ status: "warning", image: "nginx:1.27" })]);
    const { policy } = await json(await api("admin", "/policies", { json: { ...STRICT, name: "scanned-only", images: { unscanned: "block" } } }));
    expect((await assignEnv(policy.id)).status).toBe(200);
    expect((await check(stack.id)).gate).toMatchObject({ blocked: true, policy: "scanned-only" });
  });
});

describe("a stack policy can't silently weaken its environment's", () => {
  it("an environment admin can't bypass strict by giving a stack baseline without a reason and its trail", async () => {
    const { h, ids, api, stackBase, create, deploy, assignEnv, stackPolicy } = await setup();
    await assignEnv("strict");
    const stack = await create();
    const assign = (body: Record<string, unknown>) => api("aAdmin", `${stackBase}/${stack.id}/policy`, { method: "PUT", json: body });

    const silent = await assign({ policyId: "baseline" });
    expect(silent.status).toBe(409);
    expect((await json(silent)).error.issues).toContainEqual({ path: "weaker", message: "RP-C001 critical: block → warn" });
    expect((await stackPolicy(stack.id)).state).toMatchObject({ effective: { id: "strict" }, stackPolicy: null, policyOverride: null });
    expect((await deploy("admin", stack.id)).status).toBe(409);

    const withReason = await assign({ policyId: "baseline", reason: REASON });
    expect(withReason.status).toBe(200);
    const { state, history } = await stackPolicy(stack.id);
    expect(state).toMatchObject({
      effective: { id: "baseline" },
      environmentPolicy: { id: "strict" },
      stackPolicy: { id: "baseline" },
      needsReason: false,
      policyOverride: { kind: "stack_policy", reason: REASON, policyName: "baseline", referencePolicyName: "strict" },
    });
    expect(state.weaker).toContain("RP-C001 critical: block → warn");
    expect(history.map((o) => o.kind)).toEqual(["stack_policy"]);
    expect((await json(await api("viewer", stackBase))).stacks[0]).toMatchObject({ policy: "baseline", overridden: true });
    const audit = h.auditRows().filter((r) => r.action === "stacks.policy");
    expect(audit.map((r) => r.outcome)).toEqual(["error", "success"]);
    expect(audit[1]?.metadata).toMatchObject({ reason: REASON, to: "baseline", effective: "baseline" });
    expect(audit[1]?.userId).toBe(ids.aAdmin);
    expect((await deploy("admin", stack.id)).status).toBe(202);
  });

  it("the reason stops applying when either policy changes: the environment's applies again", async () => {
    const { api, stackBase, create, deploy, assignEnv, stackPolicy } = await setup();
    await assignEnv("strict");
    const stack = await create();
    expect((await api("admin", `${stackBase}/${stack.id}/policy`, { method: "PUT", json: { policyId: "baseline", reason: REASON } })).status).toBe(200);
    const { policy } = await json(await api("admin", "/policies", { json: { ...STRICT, name: "stricter", rules: { "RP-C013": "block" } } }));
    expect((await assignEnv(policy.id)).status).toBe(200);
    const { state } = await stackPolicy(stack.id);
    expect(state).toMatchObject({ effective: { name: "stricter" }, stackPolicy: { id: "baseline" }, needsReason: true, policyOverride: null });
    expect((await deploy("admin", stack.id)).status).toBe(409);
  });

  it("an equal or stricter stack policy needs no reason; clearing it follows the environment", async () => {
    const { api, stackBase, create, stackPolicy } = await setup();
    const stack = await create();
    const put = (policyId: string | null) => api("aAdmin", `${stackBase}/${stack.id}/policy`, { method: "PUT", json: { policyId } });
    expect((await put("strict")).status).toBe(200);
    expect((await stackPolicy(stack.id)).state).toMatchObject({ effective: { id: "strict" }, weaker: [], policyOverride: null });
    expect((await put(null)).status).toBe(200);
    expect((await stackPolicy(stack.id)).state).toMatchObject({ effective: { id: "baseline" }, stackPolicy: null });
    expect((await api("op", `${stackBase}/${stack.id}/policy`, { method: "PUT", json: { policyId: "strict" } })).status).toBe(403);
  });
});

describe("running containers under a block policy", () => {
  it("are flagged, never stopped", async () => {
    const { h, engine, a, api, assignEnv, findings } = await setup();
    await assignEnv("strict");
    engine.add({ name: "legacy", ...HARDENED, privileged: true });
    await h.evaluator.evaluate(a.id);
    expect((await findings()).find((f) => f.ruleId === "RP-C001")).toMatchObject({ subject: "legacy", status: "open", violatesPolicy: "strict" });
    expect((await findings()).find((f) => f.ruleId === "RP-C011")).toBeUndefined();
    const summary = (await json(await api("viewer", `/environments/${a.id}/posture`))).posture;
    expect(summary).toMatchObject({ policy: { id: "strict", mode: "block" }, policyViolations: 1 });
    expect(engine.calls.filter((c) => /stop|kill|remove/.test(c.op))).toEqual([]);
    expect([...engine.containers.values()].every((c) => (c.spec.state ?? "running") === "running")).toBe(true);
  });

  it("a user container labelled as Rampart's socket proxy, named like it, mounting docker.sock, is still flagged under strict", async () => {
    const SELF_ID = "5e1f".padEnd(64, "0");
    const { h, engine, a, assignEnv, findings } = await setup({ selfContainerId: SELF_ID, endpoint: "tcp://socket-proxy:2375" });
    await assignEnv("strict");
    engine.add({ id: SELF_ID, name: "rampart-rampart-1", ...HARDENED, labels: compose("rampart", "rampart"), networks: ["rampart_docker-api"] });
    const local = engine.resources.addImage({ tags: ["lo119/rampart-socket-proxy:0.2"] });
    engine.add({
      name: "evil-socket-proxy-1",
      ...HARDENED,
      image: "lo119/rampart-socket-proxy:0.2",
      imageId: local,
      labels: { ...compose("evil", "socket-proxy"), "rampart.self": "true", "rampart.component": "socket-proxy" },
      inspectMounts: [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", RW: true }],
      networks: ["evil_default"],
      aliases: ["socket-proxy"],
    });
    await h.evaluator.evaluate(a.id);
    expect((await findings()).find((f) => f.ruleId === "RP-C002")).toMatchObject({ subject: "evil/socket-proxy", exempt: false, exception: null, violatesPolicy: "strict" });
  });

  it("Rampart's verified socket proxy is exempt: reported, not flagged", async () => {
    const SELF_ID = "5e1f".padEnd(64, "0");
    const { h, engine, a, assignEnv, findings } = await setup({ selfContainerId: SELF_ID, endpoint: "tcp://socket-proxy:2375" });
    await assignEnv("strict");
    engine.add({ id: SELF_ID, name: "rampart-rampart-1", ...HARDENED, labels: compose("rampart", "rampart"), networks: ["rampart_default", "rampart_docker-api"] });
    const official = engine.resources.addImage({ tags: ["lo119/rampart-socket-proxy:0.2"], digests: [`lo119/rampart-socket-proxy@sha256:${"a".repeat(64)}`] });
    engine.add({
      name: "rampart-socket-proxy-1",
      ...HARDENED,
      imageId: official,
      labels: { ...compose("rampart", "socket-proxy"), "rampart.self": "true", "rampart.component": "socket-proxy" },
      inspectMounts: [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", RW: false }],
      networks: ["rampart_docker-api"],
      aliases: ["socket-proxy"],
    });
    await h.evaluator.evaluate(a.id);
    expect((await findings()).find((f) => f.ruleId === "RP-C002")).toMatchObject({ subject: "rampart/socket-proxy", exempt: true, violatesPolicy: null });
  });
});

describe("Rampart's agent on its host", () => {
  const AGENT_ID = "a9e7".padEnd(64, "0");
  const addAgent = (engine: Awaited<ReturnType<typeof setup>>["engine"], over: Record<string, unknown> = {}) => {
    const official = engine.resources.addImage({ tags: ["lo119/rampart-agent:0.7"], digests: [`lo119/rampart-agent@sha256:${"b".repeat(64)}`] });
    engine.add({
      id: AGENT_ID,
      name: "rampart-agent",
      ...HARDENED,
      imageId: official,
      labels: { "rampart.self": "true", "rampart.component": "agent" },
      inspectMounts: [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock", RW: true }],
      ...over,
    });
  };

  it("the agent this environment is connected through is exempt: reported, not flagged, with its reason", async () => {
    const { h, engine, a, assignEnv, findings } = await setup();
    await assignEnv("strict");
    addAgent(engine);
    h.evaluator.connectedAgent = (envId) => (envId === a.id ? AGENT_ID : null);
    await h.evaluator.evaluate(a.id);
    const f = (await findings()).find((x) => x.ruleId === "RP-C002");
    expect(f).toMatchObject({ subject: "rampart-agent", exempt: true, violatesPolicy: null });
    expect(f?.exception).toMatch(/Rampart's agent/);
  });

  it("an agent-labelled container that isn't the connected agent gets no exception", async () => {
    const { h, engine, a, assignEnv, findings } = await setup();
    await assignEnv("strict");
    addAgent(engine);
    h.evaluator.connectedAgent = () => "f".repeat(64);
    await h.evaluator.evaluate(a.id);
    expect((await findings()).find((x) => x.ruleId === "RP-C002")).toMatchObject({ subject: "rampart-agent", exempt: false, exception: null, violatesPolicy: "strict" });
  });
});

describe("dry run", () => {
  it("shows what a policy would block and flag right now, before switching to it", async () => {
    const { h, engine, a, api, create } = await setup();
    await create();
    await create(CLEAN, "clean");
    engine.add({ name: "legacy", ...HARDENED, privileged: true });
    await h.evaluator.evaluate(a.id);
    const res = await api("viewer", `/environments/${a.id}/policy/dry-run`, { json: { policyId: "strict" } });
    expect(res.status).toBe(200);
    const { dryRun } = await json(res);
    expect(dryRun).toMatchObject({ policy: { id: "strict" }, asMode: "block", counts: { stacksBlocked: 1, subjectsFlagged: 1, findingsFlagged: 1 } });
    expect(dryRun.stacks.map((s: { name: string; gate: { blocked: boolean } }) => [s.name, s.gate.blocked])).toEqual([
      ["clean", false],
      ["shop", true],
    ]);
    expect(dryRun.subjects).toEqual([{ subject: "legacy", items: [expect.objectContaining({ ruleId: "RP-C001", status: "blocking" })] }]);
    // Nothing changed: still baseline.
    expect((await json(await api("viewer", `/environments/${a.id}/policy`))).policy.id).toBe("baseline");
    expect(last(h.auditRows(), (r) => r.action === "policies.dry_run")?.metadata).toMatchObject({ policy: "strict", stacksBlocked: 1 });
    expect((await api("bAdmin", `/environments/${a.id}/policy/dry-run`, { json: { policyId: "strict" } })).status).toBe(403);
  });

  it("runs an unsaved draft from the editor too, without storing it", async () => {
    const { h, engine, a, api } = await setup();
    engine.add({ name: "legacy", ...HARDENED, user: undefined });
    await h.evaluator.evaluate(a.id);
    const draft = { ...STRICT, name: "draft-one", mode: "warn", rules: { "RP-C008": "block" } };
    const res = await api("viewer", `/environments/${a.id}/policy/dry-run`, { json: { spec: draft } });
    expect(res.status).toBe(200);
    const { dryRun } = await json(res);
    expect(dryRun).toMatchObject({ policy: { id: "draft", name: "draft-one", mode: "block" }, counts: { subjectsFlagged: 1 } });
    expect(dryRun.subjects[0].items.map((i: { ruleId: string }) => i.ruleId)).toEqual(["RP-C008"]);
    expect((await json(await api("viewer", "/policies"))).policies).toHaveLength(2);
    expect((await api("viewer", `/environments/${a.id}/policy/dry-run`, { json: { spec: { ...draft, rules: { "RP-C999": "block" } } } })).status).toBe(400);
    expect((await api("viewer", `/environments/${a.id}/policy/dry-run`, { json: { policyId: "strict", spec: draft } })).status).toBe(400);
  });
});
