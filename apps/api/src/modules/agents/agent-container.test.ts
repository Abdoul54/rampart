import { eq, schema } from "@rampart/db";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, FakeEngine, onlineDocker } from "../../test/harness.ts";

/**
 * Stopping, restarting or removing an agent environment's own agent (full
 * mode) disconnects the environment, and only someone on that host can start
 * it again: it takes a dedicated confirmation.
 */

const SOCK = "unix:///run/rampart/agents/edge.sock";
const AGENT_LABELS = { "rampart.self": "true", "rampart.component": "agent" };
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (stops.length) await stops.pop()?.();
});

/** A tunnel that drops mid-request: the agent went down before Docker answered. */
const dropped = () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });

async function setup(opts: { reported?: "agent" | "none"; type?: "agent" | "local" } = {}) {
  const h = createHarness();
  const engine = new FakeEngine();
  const agent = engine.add({ name: "rampart-agent", image: "lo119/rampart-agent:0.7", labels: AGENT_LABELS });
  // A second container labelled as an agent (an old one, say): not this environment's agent once it reported its own.
  const stale = engine.add({ name: "old-agent", image: "lo119/rampart-agent:0.6", labels: AGENT_LABELS, state: "exited" });
  const web = engine.add({ name: "web", image: "shop:1" });
  h.docker.set(SOCK, onlineDocker({}, engine));
  const env = h.environments.create({ name: "edge", endpoint: SOCK });
  if ((opts.type ?? "agent") === "agent") {
    h.db.update(schema.environments).set({ type: "agent" }).where(eq(schema.environments.id, env.id)).run();
    h.db.insert(schema.agents).values({ environmentId: env.id, publicKey: "k", keyFingerprint: "SHA256:k", enrolledAt: new Date(), mode: "full" }).run();
  }
  h.environments.agentContainer = () => ((opts.reported ?? "agent") === "agent" ? agent : null);
  await h.createUser("ada@example.com", [{ role: "admin" }]);
  const { cookie } = await h.login("ada@example.com");
  const req = (path: string, init: { method?: string; json?: unknown } = {}) =>
    h.request(h.app, `/api/environments/${env.id}${path}`, { ...init, cookie });
  return { h, engine, env, agent, stale, web, req };
}

const json = async (res: Response) => (await res.json()) as Record<string, any>;

describe("an agent environment's own agent", () => {
  it("is marked in the list and the detail (the reported container only)", async () => {
    const { agent, stale, web, req } = await setup();
    const list = (await json(await req("/containers"))).containers as { id: string; isAgent: boolean; isSelf: boolean }[];
    expect(Object.fromEntries(list.map((c) => [c.id, c.isAgent]))).toEqual({ [agent]: true, [stale]: false, [web]: false });
    // An agent is managed like any container on its host, never as Rampart's own.
    expect(list.every((c) => !c.isSelf)).toBe(true);
    expect((await json(await req(`/containers/${agent}`))).container).toMatchObject({ isAgent: true, isSelf: false });
    expect((await json(await req(`/containers/${web}`))).container).toMatchObject({ isAgent: false });
  });

  it("falls back to the agent label when the agent reported no container", async () => {
    const { agent, stale, req } = await setup({ reported: "none" });
    const list = (await json(await req("/containers"))).containers as { id: string; isAgent: boolean }[];
    expect(list.filter((c) => c.isAgent).map((c) => c.id).sort()).toEqual([agent, stale].sort());
  });

  it("is never marked on a local environment", async () => {
    const { req } = await setup({ type: "local" });
    const list = (await json(await req("/containers"))).containers as { isAgent: boolean }[];
    expect(list.some((c) => c.isAgent)).toBe(false);
  });

  it("needs force to stop, restart or kill, and says what it disconnects", async () => {
    const { h, engine, agent, req } = await setup();
    for (const action of ["stop", "restart", "kill"]) {
      const res = await req(`/containers/${agent}/${action}`, { json: {} });
      expect(res.status, action).toBe(409);
      const { error } = await json(res);
      expect(error.message).toBe(
        "This is the agent of edge: this disconnects edge. To reconnect you'll need access to that host (docker start rampart-agent). Pass force to do it anyway.",
      );
    }
    expect(engine.calls.filter((c) => c.op !== "inspect")).toEqual([]);
    expect(h.auditRows().filter((r) => r.action === "containers.stop")).toMatchObject([{ outcome: "error" }]);
    // Starting it needs nothing more (it reconnects).
    expect((await req(`/containers/${agent}/start`, { json: {} })).status).toBe(200);
  });

  it("with force: done, and the expected tunnel drop is reported as a disconnection", async () => {
    const { h, engine, agent, req } = await setup();
    engine.failNext.set("stop", dropped());
    const res = await req(`/containers/${agent}/stop`, { json: { force: true } });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ id: agent, action: "stop", changed: true, disconnected: true });
    expect(engine.calls.filter((c) => c.op === "stop")).toHaveLength(1);
    const row = h.auditRows().find((r) => r.action === "containers.stop");
    expect(row).toMatchObject({ outcome: "success" });
    expect(row?.metadata).toMatchObject({ force: true, agent: true, changed: true, disconnected: true });

    // A restart that comes back before the agent drops answers normally.
    expect(await json(await req(`/containers/${agent}/restart`, { json: { force: true } }))).toEqual({ id: agent, action: "restart", changed: true });
  });

  it("a dropped tunnel stays an error for any other container", async () => {
    const { engine, web, req } = await setup();
    engine.failNext.set("stop", dropped());
    const res = await req(`/containers/${web}/stop`, { json: {} });
    expect(res.status).toBe(503);
  });

  it("removing it takes the environment's name, not the container's", async () => {
    const { h, engine, agent, req } = await setup();
    const byContainer = await req(`/containers/${agent}`, { method: "DELETE", json: { confirmName: "rampart-agent", force: true } });
    expect(byContainer.status).toBe(400);
    expect((await json(byContainer)).error.message).toBe("This is the agent of edge: type the environment name exactly to confirm");
    expect(engine.calls.filter((c) => c.op === "remove")).toEqual([]);

    engine.failNext.set("remove", dropped());
    const res = await req(`/containers/${agent}`, { method: "DELETE", json: { confirmName: "edge", force: true } });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ removed: agent, disconnected: true });
    expect(h.auditRows().filter((r) => r.action === "containers.remove").at(-1)?.metadata).toMatchObject({ agent: true, disconnected: true });
  });

  it("other containers on the host keep their own name as the confirmation", async () => {
    const { web, req } = await setup();
    expect((await req(`/containers/${web}`, { method: "DELETE", json: { confirmName: "edge" } })).status).toBe(400);
    expect((await req(`/containers/${web}`, { method: "DELETE", json: { confirmName: "web" } })).status).toBe(200);
  });
});
