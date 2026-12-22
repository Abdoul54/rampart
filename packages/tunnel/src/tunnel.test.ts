import { createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import Docker from "dockerode";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { formatRelayLog } from "./agent-side.ts";
import { TUNNEL_HEADER } from "./headers.ts";
import type { LocalEndpoint } from "./rampart-side.ts";
import { BIG_IMAGE_BYTES, bigImageHash, FakeDocker } from "./test-support/fake-docker.ts";
import { connectPair, localEndpoint, type Pair, type PairOptions } from "./test-support/pair.ts";
import { TUNNEL_CLOSE, webSocketDuplex } from "./wire.ts";

let fake: FakeDocker;
let endpoint: LocalEndpoint;
let cleanupEndpoint: () => Promise<void>;
const pairs: Pair[] = [];

beforeEach(async () => {
  fake = await new FakeDocker().start();
  ({ endpoint, cleanup: cleanupEndpoint } = await localEndpoint());
});

afterEach(async () => {
  await Promise.all(pairs.splice(0).map((p) => p.close()));
  await cleanupEndpoint();
  await fake.stop();
});

async function attach(opts: Partial<PairOptions> = {}): Promise<Pair> {
  const pair = await connectPair({ docker: { socketPath: fake.path }, ...opts });
  pairs.push(pair);
  endpoint.attach(pair.client);
  return pair;
}

const docker = () => new Docker({ socketPath: endpoint.path });

/** A raw HTTP/1.1 request on the local socket (for what dockerode won't send). */
function raw(request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint.path);
    const chunks: Buffer[] = [];
    socket.on("data", (c: Buffer) => chunks.push(c));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString()));
    socket.on("error", reject);
    socket.write(request);
  });
}

function get(path: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ socketPath: endpoint.path, path }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d: string) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      })
      .on("error", reject);
  });
}

const until = async (check: () => boolean, ms = 2_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("relaying", () => {
  it("serves Docker reads through the tunnel, unlogged", async () => {
    const pair = await attach();
    expect(String(await docker().ping())).toBe("OK");
    expect(await docker().version()).toMatchObject({ Version: "29.0.0-fake" });
    expect(await docker().listContainers({ all: true })).toEqual([{ Id: "abc", Names: ["/web"] }]);
    expect(pair.logs).toEqual([]);
  });

  it("relays writes and logs each one: method, path, stream, status", async () => {
    const pair = await attach();
    await docker().getContainer("abc").stop();
    expect(fake.saw(/^\/containers\/abc\/stop$/)).toHaveLength(1);
    expect(pair.logs).toEqual([
      expect.objectContaining({ outcome: "relayed", method: "POST", path: expect.stringMatching(/\/containers\/abc\/stop$/), status: 204 }),
    ]);
    expect(pair.logs[0]?.stream).toBeGreaterThan(0);
    expect(formatRelayLog(pair.logs[0]!)).toMatch(/^relayed stream=\d+ POST ".*\/containers\/abc\/stop" status=204 ms=\d+$/);
  });

  it("never logs bodies, query strings or headers", async () => {
    const pair = await attach();
    await docker().createContainer({ name: "secret-name", Image: "x", Env: ["DB_PASSWORD=hunter2"] });
    expect(fake.saw(/^\/containers\/create$/)[0]?.body).toContain("hunter2"); // it did reach Docker
    const line = JSON.stringify(pair.logs);
    expect(line).not.toContain("hunter2");
    expect(line).not.toContain("secret-name");
    expect(pair.logs[0]?.path).toMatch(/\/containers\/create$/);
  });

  it("streams a large export intact, with flow control", async () => {
    await attach();
    const stream = await docker().getImage("big").get();
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    expect(bytes).toBe(BIG_IMAGE_BYTES);
    expect(hash.digest("hex")).toBe(bigImageHash());
  });

  it("keeps an events stream open, and closes Docker's side when the client goes away", async () => {
    const pair = await attach();
    const events = (await docker().getEvents({})) as unknown as Duplex;
    const [first] = (await once(events, "data")) as [Buffer];
    expect(JSON.parse(first.toString().split("\n")[0] ?? "")).toMatchObject({ Action: "tick" });
    expect(pair.client.activeStreams).toBe(1);
    events.destroy();
    await until(() => fake.eventStreams[0]?.closed === true);
    await until(() => pair.client.activeStreams === 0);
  });

  it("passes response headers on at once, before a body that comes much later", async () => {
    await attach();
    const started = Date.now();
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ socketPath: endpoint.path, method: "POST", path: "/v1.47/containers/abc/wait" }, (res) => {
        resolve(res.statusCode ?? 0);
        res.destroy();
      });
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("relays an exec takeover: body, 101, stdin both ways, half-close", async () => {
    const pair = await attach();
    const exec = await docker().getContainer("abc").exec({ Cmd: ["sh"], AttachStdin: true, AttachStdout: true });
    const stream = (await exec.start({ hijack: true, stdin: true })) as Duplex;
    let output = "";
    stream.on("data", (c: Buffer) => (output += c.toString()));
    stream.write("hello\n");
    await until(() => output.includes("HELLO"));
    stream.end(); // stdin closed: Docker keeps writing until it's done
    await once(stream, "end");
    expect(output).toBe("HELLO\nbye\n");
    const start = fake.saw(/^\/exec\/exec1\/start$/)[0];
    expect(JSON.parse(start?.body ?? "{}")).toMatchObject({ hijack: true, stdin: true });
    expect(pair.logs.map((l) => [l.method, l.path?.replace(/^\/v[\d.]+/, ""), l.status])).toEqual([
      ["POST", "/containers/abc/exec", 201],
      ["POST", "/exec/exec1/start", 101],
    ]);
  });
});

describe("the allowlist, enforced by the agent", () => {
  it.each(["/v1.47/build", "/v1.47/secrets", "/v1.47/swarm/init", "/v1.47/plugins", "/v1.47/auth"])(
    "refuses %s in full mode; Docker never sees it",
    async (path) => {
      const pair = await attach();
      const res = await get(path);
      expect(res.status).toBe(403);
      expect(res.headers[TUNNEL_HEADER]).toBe("refused");
      expect(JSON.parse(res.body).message).toMatch(/^Refused by the Rampart agent: \/\w+ is never relayed$/);
      expect(fake.seen).toEqual([]);
      expect(pair.logs).toEqual([expect.objectContaining({ outcome: "refused", status: 403, path })]);
    },
  );

  it("refuses a path that only becomes dangerous once decoded", async () => {
    await attach();
    const res = await get("/v1.47/containers/%2e%2e/secrets");
    expect(res.status).toBe(403);
    expect(fake.seen).toEqual([]);
  });

  describe("read-only mode", () => {
    it("serves reads", async () => {
      const pair = await attach({ mode: "read-only" });
      expect(await docker().listContainers({ all: true })).toHaveLength(1);
      expect(String(await docker().ping())).toBe("OK");
      expect(pair.logs).toEqual([]);
    });

    it("refuses lifecycle actions and creation, even when Rampart asks", async () => {
      const pair = await attach({ mode: "read-only" });
      await expect(docker().getContainer("abc").stop()).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining("This agent is read-only"),
        json: { tunnel: "read_only" },
      });
      await expect(docker().createContainer({ Image: "x" })).rejects.toMatchObject({ statusCode: 403 });
      await expect(docker().getContainer("abc").remove({ force: true })).rejects.toMatchObject({ statusCode: 403 });
      expect(fake.seen).toEqual([]);
      expect(pair.logs.map((l) => [l.outcome, l.method])).toEqual([
        ["refused", "POST"],
        ["refused", "POST"],
        ["refused", "DELETE"],
      ]);
    });

    it("refuses an exec takeover before Docker sees it, with a plain HTTP answer", async () => {
      await attach({ mode: "read-only" });
      const response = await raw(
        'POST /v1.47/exec/x/start HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n{}',
      );
      expect(response).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
      expect(response).toContain(`${TUNNEL_HEADER}: read_only`);
      expect(response).toContain("This agent is read-only");
      expect(fake.seen).toEqual([]);
    });
  });
});

describe("caps", () => {
  it("answers 503 at once when the stream cap is reached, instead of queueing", async () => {
    const pair = await attach({ agentLimits: { maxStreams: 2 } });
    await until(() => pair.client.capacity === 2); // the agent's settings arrived
    const held = [(await docker().getEvents({})) as unknown as Duplex, (await docker().getEvents({})) as unknown as Duplex];
    const started = Date.now();
    const res = await get("/v1.47/containers/json");
    expect(Date.now() - started).toBeLessThan(500);
    expect(res.status).toBe(503);
    expect(res.headers[TUNNEL_HEADER]).toBe("busy");
    for (const s of held) s.destroy();
    await until(() => pair.client.activeStreams === 0);
    expect((await get("/v1.47/containers/json")).status).toBe(200);
  });

  it("rate-limits requests on the agent", async () => {
    const pair = await attach({ agentLimits: { ratePerSecond: 0.001, rateBurst: 3 } });
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await get("/_ping")).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(pair.logs).toEqual([expect.objectContaining({ outcome: "refused", status: 429, reason: "rate limit" })]);
  });

  it("refuses a body over the cap, by declared length or as it streams", async () => {
    const pair = await attach({ agentLimits: { maxRequestBodyBytes: 1024 } });
    await expect(docker().createContainer({ Image: "x", Labels: { big: "y".repeat(2048) } })).rejects.toMatchObject({ statusCode: 413 });
    const chunked = await raw(
      `POST /v1.47/containers/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n800\r\n${"z".repeat(2048)}\r\n0\r\n\r\n`,
    );
    expect(chunked).toMatch(/^HTTP\/1\.1 413 /);
    expect(fake.saw(/^\/containers\/create$/).every((r) => r.body.length <= 1024)).toBe(true);
    // One refusal per request, however many chunks followed.
    expect(pair.logs.filter((l) => l.status === 413)).toHaveLength(2);
  });
});

describe("the WebSocket link", () => {
  async function wsPair(max: number) {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(wss, "listening");
    const accepted = once(wss, "connection") as Promise<[WebSocket]>;
    const client = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`);
    await once(client, "open");
    const [server] = await accepted;
    return { client, server, duplex: webSocketDuplex(server, { maxMessageBytes: max }), close: () => wss.close() };
  }

  it("closes on a message over the cap", async () => {
    const { client, close } = await wsPair(1024);
    client.send(Buffer.alloc(4096));
    const [code] = (await once(client, "close")) as [number];
    expect(code).toBe(TUNNEL_CLOSE.tooBig);
    close();
  });

  it("closes on a text message", async () => {
    const { client, close } = await wsPair(1024);
    client.send("hello");
    const [code] = (await once(client, "close")) as [number];
    expect(code).toBe(TUNNEL_CLOSE.unsupportedData);
    close();
  });

  it("splits large writes into messages under the cap", async () => {
    const { client, duplex, close } = await wsPair(1024);
    const sizes: number[] = [];
    client.on("message", (m: Buffer) => sizes.push(m.length));
    duplex.write(Buffer.alloc(5000));
    await until(() => sizes.reduce((a, b) => a + b, 0) === 5000);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1024);
    duplex.destroy();
    close();
  });
});

describe("connection state", () => {
  it("answers 503 offline with no tunnel, and recovers when an agent reconnects", async () => {
    await expect(docker().ping()).rejects.toMatchObject({ statusCode: 503, message: expect.stringContaining('The agent for "edge" is not connected') });
    const exec = await raw(
      "POST /v1.47/exec/x/start HTTP/1.1\r\nHost: docker\r\nContent-Length: 0\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n",
    );
    expect(exec).toMatch(/^HTTP\/1\.1 503 /);

    const first = await attach();
    expect(String(await docker().ping())).toBe("OK");

    first.agent.close("agent restarting");
    await first.client.closed;
    expect(endpoint.tunnel).toBeNull();
    expect((await get("/_ping")).headers[TUNNEL_HEADER]).toBe("offline");

    await attach(); // the agent's next connection
    expect(String(await docker().ping())).toBe("OK");
  });

  it("closing the tunnel from Rampart (revocation) ends open streams and Docker's side of them", async () => {
    const pair = await attach();
    const events = (await docker().getEvents({})) as unknown as Duplex;
    events.on("error", () => {});
    await once(events, "data");
    pair.client.close("revoked");
    expect(await pair.client.closed).toBe("revoked");
    await pair.agent.closed;
    await until(() => fake.eventStreams[0]?.closed === true);
    expect((await get("/_ping")).status).toBe(503);
  });

  const stall = (pair: Pair) => {
    // Nothing gets through, nothing closes: a NAT that dropped the mapping.
    (pair.agentSocket as unknown as { _socket: net.Socket })._socket.pause();
    (pair.rampartSocket as unknown as { _socket: net.Socket })._socket.pause();
  };
  const fast = { intervalMs: 50, timeoutMs: 100 };

  it("Rampart notices a dead link through heartbeats and marks the agent offline", async () => {
    const pair = await attach({ rampartHeartbeat: fast });
    expect(String(await docker().ping())).toBe("OK");
    stall(pair);
    expect(await pair.client.closed).toBe("no answer to a ping within 100 ms");
    expect(endpoint.tunnel).toBeNull();
  });

  it("the agent notices a dead link through heartbeats (and would reconnect)", async () => {
    const pair = await attach({ agentHeartbeat: fast });
    expect(String(await docker().ping())).toBe("OK");
    stall(pair);
    expect(await pair.agent.closed).toBe("no answer to a ping within 100 ms");
  });
});
