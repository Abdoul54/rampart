import { eq, schema } from "@rampart/db";
import type { AgentMode } from "@rampart/shared";
import { afterEach, describe, expect, it } from "vitest";
import { mapDockerError } from "../../lib/docker-call.ts";
import { createHarness, FakeEngine, onlineDocker } from "../../test/harness.ts";

/**
 * A read-only agent refuses every change on its host (its allowlist, in
 * packages/tunnel). Rampart says so clearly: up front when the agent reports
 * read-only, and from the tunnel's own refusal when it didn't (or changed).
 */

const SOCK = "unix:///run/rampart/agents/edge.sock";
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (stops.length) await stops.pop()?.();
});

async function setup(mode: AgentMode | null) {
  const h = createHarness();
  const engine = new FakeEngine();
  const web = engine.add({ name: "web", image: "shop:1" });
  h.docker.set(SOCK, onlineDocker({}, engine));
  const env = h.environments.create({ name: "edge", endpoint: SOCK });
  // An agent environment whose agent reported `mode` when it connected.
  h.db.update(schema.environments).set({ type: "agent" }).where(eq(schema.environments.id, env.id)).run();
  h.db.insert(schema.agents).values({ environmentId: env.id, publicKey: "k", keyFingerprint: "SHA256:k", enrolledAt: new Date(), mode }).run();
  await h.createUser("ada@example.com", [{ role: "admin" }]);
  const { cookie } = await h.login("ada@example.com");
  const base = `/api/environments/${env.id}`;
  const req = (path: string, init: { method?: string; json?: unknown } = {}) => h.request(h.app, `${base}${path}`, { ...init, cookie });
  return { h, engine, env, web, req, cookie };
}

const body = async (res: Response) => (await res.json()) as { error: { code: string; message: string } };

describe("a read-only agent", () => {
  it("refuses every change up front with a clear reason, before Docker is asked", async () => {
    const { h, engine, env, web, req } = await setup("read-only");
    const created = await req("/stacks", { json: { name: "shop", composeYaml: "services:\n  web:\n    image: nginx:1.27\n" } });
    expect(created.status).toBe(201);
    const stackId = ((await created.json()) as { stack: { id: string } }).stack.id;

    const attempts: [string, Promise<Response> | Response][] = [
      ["restart", req(`/containers/${web}/restart`, { json: {} })],
      ["remove", req(`/containers/${web}`, { method: "DELETE", json: { confirmName: "web" } })],
      ["deploy", req(`/stacks/${stackId}/deploy`, { json: {} })],
      ["stack stop", req(`/stacks/${stackId}/stop`, { json: {} })],
      ["pull", req("/images/pull", { json: { ref: "nginx:1.27" } })],
      ["image prune", req("/images/prune", { json: { mode: "dangling", confirmName: env.name } })],
      ["volume prune", req("/volumes/prune", { json: { confirmName: env.name } })],
      ["network prune", req("/networks/prune", { json: { confirmName: env.name } })],
    ];
    for (const [what, pending] of attempts) {
      const res = await pending;
      expect(res.status, what).toBe(403);
      const { error } = await body(res);
      expect(error.code, what).toBe("agent_read_only");
      expect(error.message, what).toMatch(/^This agent is read-only/);
    }
    expect(engine.calls.filter((c) => c.op !== "inspect")).toEqual([]);
    // Saving the file only ran `compose config` (no daemon change); no job started.
    expect(h.compose.runs.map((r) => r.args[0])).toEqual(["config"]);
    // Audited like any refusal.
    expect(h.auditRows().find((r) => r.action === "containers.restart")).toMatchObject({ outcome: "denied" });
  });

  it("still serves reads: lists, inspect, logs, stats", async () => {
    const { web, req } = await setup("read-only");
    expect((await req("/containers")).status).toBe(200);
    expect((await req(`/containers/${web}`)).status).toBe(200);
    expect((await req(`/containers/${web}/stats`)).status).toBe(200);
    expect((await req("/images")).status).toBe(200);
  });

  it("refuses a terminal before the socket opens", async () => {
    const { h, env, web, cookie } = await setup("read-only");
    const server = await h.listen();
    stops.push(server.close);
    const res = await h.openSocket(`${server.ws}/ws/environments/${env.id}/containers/${web}/exec`, { cookie });
    expect(res.status).toBe(403);
    expect(h.auditRows().find((r) => r.action === "exec.started")).toMatchObject({ outcome: "denied" });
  });

  it("when the agent didn't say (or changed its mode), the tunnel's refusal still reads as read-only, not as a Docker error", async () => {
    const { engine, web, req } = await setup(null);
    const message = "This agent is read-only: it refuses changes, exec and attach";
    engine.failNext.set(
      "restart",
      Object.assign(new Error(`(HTTP code 403) ${message}`), { statusCode: 403, json: { message, tunnel: "read_only" } }),
    );
    const res = await req(`/containers/${web}/restart`, { json: {} });
    expect(res.status).toBe(403);
    expect((await body(res)).error).toMatchObject({ code: "agent_read_only", message: expect.stringMatching(/^This agent is read-only/) });
  });

  it("a full-mode agent is not refused", async () => {
    const { engine, web, req } = await setup("full");
    expect((await req(`/containers/${web}/restart`, { json: {} })).status).toBe(200);
    expect(engine.calls.map((c) => c.op)).toContain("restart");
  });
});

describe("the tunnel's own answers", () => {
  const tunnelError = (statusCode: number, tunnel: string, message = "m") =>
    Object.assign(new Error(message), { statusCode, json: { message, tunnel } });

  it.each([
    ["read_only", 403, 403, "agent_read_only"],
    ["refused", 403, 403, "forbidden"],
    ["offline", 503, 503, "docker_unavailable"],
    ["unreachable", 502, 503, "docker_unavailable"],
    ["failed", 502, 503, "docker_unavailable"],
    ["busy", 503, 429, "rate_limited"],
    ["rate", 429, 429, "rate_limited"],
    ["too_large", 413, 413, "payload_too_large"],
  ])("%s becomes a clear API error, never a 502 from Docker", (kind, from, status, code) => {
    expect(mapDockerError(tunnelError(from, kind))).toMatchObject({ status, code });
  });

  it("an unknown kind is treated as Docker's own answer", () => {
    expect(mapDockerError(tunnelError(403, "made-up"))).toMatchObject({ status: 502, code: "internal" });
  });
});
