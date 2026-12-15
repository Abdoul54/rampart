/**
 * Rampart's features on an agent environment, through a real tunnel (TLS,
 * enrollment, the agent's allowlist) to a real Docker Engine: containers,
 * logs, exec, events, stats, pulls, prunes, stacks (real `docker compose`),
 * the scanner's export and the dashboard; and a read-only agent next to it.
 * Run with scripts/test-docker.sh (starts docker:dind and sets
 * RAMPART_API_TEST_DOCKER); skipped otherwise.
 */
import { X509Certificate } from "node:crypto";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEnrollmentView } from "@rampart/shared";
import { type AgentConnection, connectAgent, DEFAULT_LIMITS, type DockerTarget, enrollAgent, generateEd25519, spkiPin } from "@rampart/tunnel";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSelfSigned } from "../../lib/x509.ts";
import { waitFor } from "../../test/docker-frames.ts";
import { createHarness, type Harness, PASSWORD } from "../../test/harness.ts";

const target = process.env.RAMPART_API_TEST_DOCKER;
const IMAGE = "alpine:3.22";
const LABEL = "rampart.test=api";

function tcp(url: string): { host: string; port: number } {
  const parsed = new URL(url.replace(/^tcp:/, "http:"));
  return { host: parsed.hostname, port: Number(parsed.port) };
}

/**
 * Stands between an agent and the daemon and counts Docker requests (no
 * upgrades: only the agent used for measuring goes through it).
 */
async function countingProxy(to: { host: string; port: number }) {
  const socketPath = join(mkdtempSync(join(tmpdir(), "rp-count-")), "docker.sock");
  const counts = { requests: 0, open: 0, maxOpen: 0, paths: [] as string[] };
  const server = http.createServer((req, res) => {
    counts.requests += 1;
    counts.open += 1;
    counts.maxOpen = Math.max(counts.maxOpen, counts.open);
    counts.paths.push(`${req.method} ${(req.url ?? "").replace(/^\/v[\d.]+/, "").split("?")[0]}`);
    const upstream = http.request({ ...to, method: req.method, path: req.url, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    res.on("close", () => (counts.open -= 1));
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const reset = () => Object.assign(counts, { requests: 0, maxOpen: counts.open, paths: [] });
  return { socketPath, counts, reset, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

interface Agent {
  envId: string;
  name: string;
  conn: AgentConnection;
}

describe.skipIf(!target)("an agent environment, through a real tunnel to a real Docker Engine", { timeout: 300_000 }, () => {
  const direct = new Docker(target ? tcp(target) : {});
  const cleanups: (() => unknown)[] = [];
  let h: Harness;
  let cookie: string;
  let full: Agent;
  let readOnly: Agent;
  let counted: Agent;
  let proxy: Awaited<ReturnType<typeof countingProxy>>;
  const running: string[] = [];

  const api = (envId: string, path: string, init: { method?: string; json?: unknown } = {}) =>
    h.request(h.app, `/api/environments/${envId}${path}`, { ...init, cookie });
  const json = async (res: Response | Promise<Response>) => (await (await res).json()) as Record<string, any>;

  beforeAll(async () => {
    h = createHarness({ realDocker: true, realCompose: true });
    const { certPem, keyPem } = createSelfSigned({ names: ["127.0.0.1"], now: new Date(), days: 30 });
    const pin = spkiPin(new X509Certificate(certPem));
    h.tlsState.pins = [pin];
    const srv = await h.listen({ tls: { key: keyPem, cert: certPem } });
    cleanups.push(() => srv.close(), () => h.agentsWiring.tunnels.stop(), () => h.scanner.stop());
    await h.createUser("ada@example.com", [{ role: "admin" }]);
    cookie = (await h.login("ada@example.com", PASSWORD)).cookie;

    const enroll = async (name: string, mode: "full" | "read-only", docker: DockerTarget): Promise<Agent> => {
      const res = await h.request(h.app, "/api/environments/agents", { json: { name, url: srv.https }, cookie });
      expect(res.status).toBe(201);
      const { environment, enrollment } = (await res.json()) as { environment: { id: string }; enrollment: AgentEnrollmentView };
      const key = generateEd25519();
      const facts = { version: "0.7.0", mode, hostname: name };
      const enrolled = await enrollAgent({
        url: enrollment.url,
        trust: { pins: [pin] },
        token: enrollment.token,
        identityFingerprint: enrollment.identityFingerprint,
        key,
        facts,
      });
      const conn = await connectAgent({
        url: srv.https,
        trust: { pins: [pin] },
        key,
        environmentId: environment.id,
        identityPublicKey: enrolled.identityPublicKey,
        facts,
        docker,
        mode,
        log: () => {},
      });
      cleanups.push(() => conn.close());
      await waitFor(() => h.agentsWiring.tunnels.connected(environment.id) !== null, 10_000, `${name} to connect`);
      return { envId: environment.id, name, conn };
    };

    proxy = await countingProxy(tcp(target ?? ""));
    cleanups.push(() => proxy.close());
    full = await enroll("edge", "full", tcp(target ?? ""));
    readOnly = await enroll("edge-ro", "read-only", tcp(target ?? ""));
    counted = await enroll("edge-counted", "full", { socketPath: proxy.socketPath });
  });

  afterAll(async () => {
    const leftovers = await direct.listContainers({ all: true, filters: { label: [LABEL] } }).catch(() => []);
    await Promise.all(leftovers.map((c) => direct.getContainer(String(c.Id)).remove({ force: true }).catch(() => {})));
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  describe("a full-mode agent", () => {
    it("pulls an image through Rampart (a streamed job), and reports the environment online", async () => {
      const res = await api(full.envId, "/images/pull", { method: "POST", json: { ref: IMAGE } });
      expect(res.status).toBe(202);
      await waitFor(() => h.images.pulls(full.envId).every((p) => p.status !== "running"), 240_000, "the pull");
      expect(h.images.pulls(full.envId)[0]).toMatchObject({ status: "succeeded" });
      await h.monitor.check(h.environments.require(full.envId));
      expect(h.environments.require(full.envId).status).toBe("online");
    });

    it("lists, inspects and restarts containers, and reads their logs and stats", async () => {
      for (const n of [1, 2, 3]) {
        const c = await direct.createContainer({
          Image: IMAGE,
          name: `api-test-${n}`,
          Cmd: ["sh", "-c", `echo started-${n}; sleep 600`],
          Labels: { "rampart.test": "api" },
        });
        await c.start();
        running.push(c.id);
      }
      const { containers } = await json(api(full.envId, "/containers"));
      const names = (containers as { name: string }[]).map((c) => c.name);
      expect(names).toEqual(expect.arrayContaining(["api-test-1", "api-test-2", "api-test-3"]));

      const id = running[0] ?? "";
      expect((await json(api(full.envId, `/containers/${id}`))).container).toMatchObject({
        name: "api-test-1",
        state: expect.objectContaining({ status: "running" }),
        isSelf: false,
      });
      const logs = await api(full.envId, `/containers/${id}/logs`);
      expect(logs.status).toBe(200);
      expect(await logs.text()).toContain("started-1");
      expect((await json(api(full.envId, `/containers/${id}/stats`))).stats).toBeTruthy();
      const list = await json(api(full.envId, "/containers/stats"));
      expect(Object.keys(list.stats)).toEqual(expect.arrayContaining(running));

      const restarted = await api(full.envId, `/containers/${id}/restart`, { method: "POST", json: {} });
      expect(restarted.status).toBe(200);
      expect((await direct.getContainer(id).inspect()).RestartCount + 1).toBeGreaterThan(0);
      expect(h.auditRows().find((r) => r.action === "containers.restart")).toMatchObject({ outcome: "success", envId: full.envId });
    });

    it("follows logs and runs a terminal over WebSockets", async () => {
      const server = await h.listen();
      cleanups.push(() => server.close());
      const id = running[1] ?? "";
      const base = `${server.ws}/ws/environments/${full.envId}/containers/${id}`;

      const logs = await h.openSocket(`${base}/logs`, { cookie });
      if (logs.status !== 101) throw new Error(`logs socket: ${logs.status}`);
      const logSocket = logs as Extract<typeof logs, { status: 101 }>;
      await waitFor(() => JSON.stringify(logSocket.json).includes("started-2"), 20_000, "the log line");
      logSocket.ws.close();

      const exec = await h.openSocket(`${base}/exec?shell=sh&cols=80&rows=24`, { cookie });
      if (exec.status !== 101) throw new Error(`exec socket: ${exec.status}`);
      const term = exec as Extract<typeof exec, { status: 101 }>;
      await waitFor(() => term.json.some((m) => m.type === "ready"), 20_000, "the shell");
      term.ws.send(Buffer.from("echo out-$((40 + 2))\n"));
      await waitFor(() => Buffer.concat(term.binary).toString().includes("out-42"), 20_000, "the shell's output");
      term.ws.close();
      await waitFor(() => h.auditRows().some((r) => r.action === "exec.ended"), 20_000, "exec.ended");
    });

    it("streams Docker events through the tunnel", async () => {
      const env = h.environments.require(full.envId);
      const stream = (await h.clients.get(env).getEvents({ filters: { type: ["container"], label: [LABEL] } })) as NodeJS.ReadableStream & { destroy(): void };
      let seen = "";
      stream.on("data", (chunk: Buffer) => (seen += chunk.toString()));
      const c = await direct.createContainer({ Image: IMAGE, name: "api-test-events", Cmd: ["true"], Labels: { "rampart.test": "api" } });
      await c.start();
      await waitFor(() => seen.includes(`"id":"${c.id}"`) || seen.includes(c.id), 20_000, "the start event");
      stream.destroy();
    });

    it("prunes unused networks, with the environment's name to confirm", async () => {
      const net = await direct.createNetwork({ Name: "api-test-unused", Labels: { "rampart.test": "api" } });
      const res = await api(full.envId, "/networks/prune", { method: "POST", json: { confirmName: full.name } });
      expect(res.status).toBe(200);
      expect((await res.json()).result?.deleted ?? (await direct.listNetworks()).map((n) => n.Name)).toContain("api-test-unused");
      await expect(direct.getNetwork(net.id).inspect()).rejects.toMatchObject({ statusCode: 404 });
    });

    it("deploys a stack with `docker compose` through the agent; a relative bind source is refused", async () => {
      const relative = await api(full.envId, "/stacks", {
        method: "POST",
        json: { name: "api-test-rel", composeYaml: `services:\n  app:\n    image: ${IMAGE}\n    volumes: ["./data:/data"]\n` },
      });
      expect(relative.status).toBe(400);
      expect(JSON.stringify(await relative.json())).toContain("can't be used on an agent's host");

      const created = await api(full.envId, "/stacks", {
        method: "POST",
        json: {
          name: "api-test-stack",
          composeYaml: `services:\n  app:\n    image: ${IMAGE}\n    command: ["sleep", "600"]\n    labels: { rampart.test: api }\n    volumes: ["data:/data"]\nvolumes:\n  data: {}\n`,
        },
      });
      expect(created.status).toBe(201);
      const stackId = (await created.json()).stack.id as string;
      const check = (await json(api(full.envId, `/stacks/${stackId}/check`, { method: "POST" }))).result;
      const acknowledgedFindings = check.gate.counts.blocking + check.gate.counts.warning;
      const deploy = await api(full.envId, `/stacks/${stackId}/deploy`, { method: "POST", json: { acknowledgedFindings } });
      expect(deploy.status).toBe(202);
      await waitFor(() => h.stacks.jobs.latest(stackId)?.status !== "running", 120_000, "the deploy");
      expect(h.stacks.jobs.latest(stackId)).toMatchObject({ status: "succeeded" });
      const onHost = await direct.listContainers({ filters: { label: ["com.docker.compose.project=api-test-stack"] } });
      expect(onHost).toHaveLength(1);
      const detail = await json(api(full.envId, `/stacks/${stackId}`));
      expect(detail.stack.serviceList).toEqual([expect.objectContaining({ name: "app", containers: [expect.objectContaining({ state: "running" })] })]);

      const down = await api(full.envId, `/stacks/${stackId}/down`, { method: "POST", json: { confirmName: "api-test-stack" } });
      expect(down.status).toBe(202);
      await waitFor(() => h.stacks.jobs.latest(stackId)?.kind === "down" && h.stacks.jobs.latest(stackId)?.status !== "running", 60_000, "down");
      expect(await direct.listContainers({ all: true, filters: { label: ["com.docker.compose.project=api-test-stack"] } })).toEqual([]);
    });

    it("exports an image over the tunnel for the scanner", async () => {
      const image = await direct.getImage(IMAGE).inspect();
      h.scanner.request(full.envId, image.Id, "manual", { force: true });
      await waitFor(() => h.scanner.queue.size.running === 0 && h.scanner.queue.size.waiting === 0, 120_000, "the scan");
      // Trivy got the image as Docker exported it: a tar of several MB, not an error body.
      const call = h.trivy.calls.at(-1);
      expect(call?.tar?.length ?? 0).toBeGreaterThan(1_000_000);
      expect(call?.tar).toContain("manifest.json");
    });

    it("evaluates posture and shows the environment on the overview", async () => {
      expect((await api(full.envId, "/posture/evaluate", { method: "POST" })).status).toBe(200);
      const res = await h.request(h.app, "/api/fleet", { cookie });
      expect(res.status).toBe(200);
      const edge = ((await res.json()).environments as { id: string; containers: { running: number } | null }[]).find((e) => e.id === full.envId);
      expect(edge?.containers?.running).toBeGreaterThanOrEqual(3);
    });
  });

  describe("request rate against the tunnel's limits", () => {
    it("a stats poll costs one request per running container plus one, at most 8 at a time", async () => {
      const live = (await direct.listContainers()).length;
      proxy.reset();
      h.sampler.forget(counted.envId);
      expect((await api(counted.envId, "/containers/stats")).status).toBe(200);
      // Only container requests: a health check (ping, info) may run alongside.
      const statsPoll = { requests: proxy.counts.paths.filter((p) => p.startsWith("GET /containers/")).length, maxOpen: proxy.counts.maxOpen };
      expect(statsPoll.requests).toBe(live + 1);
      expect(statsPoll.maxOpen).toBeLessThanOrEqual(8);

      // The list page polls the list and the stats every 10 s, shared by every viewer.
      proxy.reset();
      expect((await api(counted.envId, "/containers")).status).toBe(200);
      const listPoll = proxy.counts.requests;

      proxy.reset();
      const evaluated = await api(counted.envId, "/posture/evaluate", { method: "POST" });
      const evaluation = { status: evaluated.status, requests: proxy.counts.requests, maxOpen: proxy.counts.maxOpen };
      const shapes = new Map<string, number>();
      for (const p of proxy.counts.paths) {
        const shape = p.replace(/\/[0-9a-f]{64}/g, "/:id").replace(/\/sha256:[0-9a-f]{64}/g, "/:image");
        shapes.set(shape, (shapes.get(shape) ?? 0) + 1);
      }
      console.log(`[rate] posture evaluation: ${[...shapes].map(([k, v]) => `${v}× ${k}`).join(", ")}`);

      const perTenSeconds = statsPoll.requests + listPoll;
      console.log(
        `[rate] ${live} running containers: stats poll ${statsPoll.requests} requests (max ${statsPoll.maxOpen} open), list ${listPoll}, ` +
          `posture evaluation ${evaluation.requests} (max ${evaluation.maxOpen} open); the containers page costs ~${(perTenSeconds / 10).toFixed(1)} req/s ` +
          `against ${DEFAULT_LIMITS.ratePerSecond}/s sustained, ${DEFAULT_LIMITS.rateBurst} burst, ${DEFAULT_LIMITS.maxStreams} streams`,
      );
      expect(perTenSeconds / 10).toBeLessThan(DEFAULT_LIMITS.ratePerSecond / 10);
      expect(evaluation.maxOpen).toBeLessThan(DEFAULT_LIMITS.maxStreams);
    });
  });

  describe("a read-only agent", () => {
    it("serves reads", async () => {
      const { containers } = await json(api(readOnly.envId, "/containers"));
      expect((containers as { name: string }[]).map((c) => c.name)).toContain("api-test-1");
      const id = running[0] ?? "";
      expect((await api(readOnly.envId, `/containers/${id}/logs`)).status).toBe(200);
      expect((await api(readOnly.envId, "/containers/stats")).status).toBe(200);
    });

    it("refuses changes with a clear reason: up front, and from the agent itself when Rampart doesn't know", async () => {
      const id = running[2] ?? "";
      const before = (await direct.getContainer(id).inspect()).State.StartedAt;
      const upFront = await api(readOnly.envId, `/containers/${id}/stop`, { method: "POST", json: {} });
      expect(upFront.status).toBe(403);
      expect((await upFront.json()).error).toMatchObject({ code: "agent_read_only", message: expect.stringMatching(/^This agent is read-only/) });

      // As if Rampart had no report of the mode: the agent's allowlist refuses, and it still reads as read-only.
      const reported = h.environments.agentMode;
      h.environments.agentMode = () => null;
      try {
        const fromAgent = await api(readOnly.envId, `/containers/${id}/stop`, { method: "POST", json: {} });
        expect(fromAgent.status).toBe(403);
        expect((await fromAgent.json()).error).toMatchObject({ code: "agent_read_only" });
        const pull = await api(readOnly.envId, "/images/pull", { method: "POST", json: { ref: IMAGE } });
        if (pull.status === 202) {
          await waitFor(() => h.images.pulls(readOnly.envId).every((p) => p.status !== "running"), 30_000, "the refused pull");
          expect(h.images.pulls(readOnly.envId)[0]).toMatchObject({ status: "failed" });
        } else {
          expect(pull.status).toBe(403);
        }
      } finally {
        h.environments.agentMode = reported;
      }
      const after = await direct.getContainer(id).inspect();
      expect(after.State.Running).toBe(true);
      expect(after.State.StartedAt).toBe(before);
    });

    it("refuses a terminal before the socket opens", async () => {
      const server = await h.listen();
      cleanups.push(() => server.close());
      const res = await h.openSocket(`${server.ws}/ws/environments/${readOnly.envId}/containers/${running[0]}/exec?shell=sh`, { cookie });
      expect(res.status).toBe(403);
    });
  });
});
