import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { dockerEndpointTargets, OutboundBlockedError, OutboundGuard, type ProtectedTarget, selfTargets } from "./guard.ts";
import { guardedRequest, OutboundError } from "./http.ts";
import { allowlistEntryProblem, classifyIp, parseIp } from "./ip.ts";

function guard(opts: { dns?: Record<string, string[]>; allow?: string[]; protect?: ProtectedTarget[]; testAllow?: (a: string, p: number) => boolean } = {}) {
  const lookups: string[] = [];
  const g = new OutboundGuard({
    allowlist: () => opts.allow ?? [],
    protectedTargets: () => opts.protect ?? [],
    resolve: async (host) => {
      lookups.push(host);
      const list = opts.dns?.[host];
      if (!list) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" });
      return list.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    },
    ...(opts.testAllow ? { testAllow: opts.testAllow } : {}),
  });
  return { g, lookups };
}

const blocked = async (p: Promise<unknown>) => {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OutboundBlockedError);
  return (error as OutboundBlockedError).message;
};

describe("IP classification", () => {
  it.each([
    ["127.0.0.1", "never"],
    ["127.255.255.254", "never"],
    ["0.0.0.0", "never"],
    ["169.254.169.254", "never"],
    ["100.100.100.200", "never"],
    ["224.0.0.1", "never"],
    ["255.255.255.255", "never"],
    ["10.1.2.3", "private"],
    ["172.16.0.1", "private"],
    ["172.31.255.255", "private"],
    ["192.168.1.1", "private"],
    ["100.64.0.1", "private"],
    ["172.32.0.1", "public"],
    ["8.8.8.8", "public"],
    ["::1", "never"],
    ["::", "never"],
    ["fe80::1", "never"],
    ["fe80::1%eth0", "never"],
    ["ff02::1", "never"],
    ["fd00:ec2::254", "never"],
    ["fd12:3456::1", "private"],
    ["fc00::1", "private"],
    ["::ffff:127.0.0.1", "never"],
    ["::ffff:7f00:1", "never"],
    ["0:0:0:0:0:ffff:7f00:0001", "never"],
    ["::ffff:169.254.169.254", "never"],
    ["::ffff:10.0.0.1", "private"],
    ["::ffff:8.8.8.8", "public"],
    ["64:ff9b::a9fe:a9fe", "never"],
    ["64:ff9b::7f00:1", "never"],
    ["2002:7f00:1::1", "never"],
    ["2002:a00:1::", "private"],
    ["::127.0.0.1", "never"],
    ["2001:db8::1", "never"],
    ["2001:4860:4860::8888", "public"],
  ])("%s is %s", (address, kind) => {
    const ip = parseIp(address);
    expect(ip).not.toBeNull();
    expect(classifyIp(ip!).kind).toBe(kind);
  });
});

describe("allowlist entries", () => {
  it("open private ranges only", () => {
    for (const ok of ["10.0.0.0/8", "172.16.0.0/12", "192.168.1.20", "192.168.0.0/16", "fd00::/8", "ntfy.lan", "100.64.0.0/10"]) expect(allowlistEntryProblem(ok), ok).toBeNull();
    for (const bad of ["127.0.0.1", "127.0.0.0/8", "169.254.169.254", "::1", "::ffff:127.0.0.1", "fe80::/10", "localhost", "api.localhost", "metadata.google.internal", "100.100.100.200"]) {
      expect(allowlistEntryProblem(bad), bad).toMatch(/can't be opened/);
    }
    for (const bad of ["8.8.8.8", "0.0.0.0/0", "10.0.0.0/7", "172.0.0.0/8", "2001:4860::/32"]) expect(allowlistEntryProblem(bad), bad).toMatch(/can't be opened|isn't a private range/);
  });
});

describe("outbound guard", () => {
  it("refuses loopback, link-local and metadata IP literals in every spelling the URL parser accepts", async () => {
    const { g } = guard();
    // What WHATWG URL makes of the odd IPv4 forms: http://2130706433/ is 127.0.0.1.
    for (const url of ["http://127.0.0.1/", "http://2130706433/", "http://0x7f.1/", "http://0177.0.0.1/", "http://127.1/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/", "http://169.254.169.254/latest/meta-data/", "http://[::ffff:a9fe:a9fe]/", "http://[64:ff9b::a9fe:a9fe]/", "http://0.0.0.0/"]) {
      const host = new URL(url).hostname;
      await blocked(g.resolve(host, 80));
    }
    expect(await blocked(g.resolve("169.254.169.254", 80))).toMatch(/link-local/);
  });

  it("refuses localhost names and metadata names without resolving them", async () => {
    const { g, lookups } = guard({ dns: { localhost: ["8.8.8.8"] } });
    expect(await blocked(g.resolve("localhost", 80))).toMatch(/loopback name/);
    await blocked(g.resolve("api.localhost", 80));
    await blocked(g.resolve("metadata.google.internal", 80));
    expect(lookups).toEqual([]);
  });

  it("checks what a name resolves to: private and loopback answers are refused, mixed answers too", async () => {
    const { g } = guard({ dns: { "evil.example": ["127.0.0.1"], "lan.example": ["192.168.1.20"], "mixed.example": ["93.184.215.14", "10.0.0.7"], "v6.example": ["::ffff:169.254.169.254"], "ok.example": ["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"] } });
    expect(await blocked(g.resolve("evil.example", 443))).toMatch(/evil\.example:443 \(127\.0\.0\.1\) is a loopback address/);
    expect(await blocked(g.resolve("lan.example", 443))).toMatch(/private address: add it to the private hosts allowlist/);
    expect(await blocked(g.resolve("mixed.example", 443))).toMatch(/10\.0\.0\.7/);
    await blocked(g.resolve("v6.example", 443));
    expect(await g.resolve("ok.example", 443)).toEqual([
      { address: "93.184.215.14", family: 4, allowlisted: false },
      { address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6, allowlisted: false },
    ]);
  });

  it("the allowlist opens private hosts by name, IP or CIDR, and never loopback, link-local or metadata", async () => {
    const { g } = guard({
      dns: { "ntfy.lan": ["192.168.1.20"], "other.lan": ["192.168.1.21"], "sneaky.lan": ["127.0.0.1"], "meta.lan": ["169.254.169.254"] },
      allow: ["ntfy.lan", "10.0.0.0/8", "fd00::/8", "sneaky.lan", "meta.lan", "127.0.0.0/8", "169.254.0.0/16"],
    });
    expect(await g.resolve("ntfy.lan", 80)).toEqual([{ address: "192.168.1.20", family: 4, allowlisted: true }]);
    await blocked(g.resolve("other.lan", 80));
    expect(await g.resolve("10.9.8.7", 80)).toEqual([{ address: "10.9.8.7", family: 4, allowlisted: true }]);
    await blocked(g.resolve("sneaky.lan", 80));
    await blocked(g.resolve("meta.lan", 80));
    await blocked(g.resolve("127.0.0.1", 80));
    await blocked(g.resolve("169.254.169.254", 80));
    // ULA metadata (AWS IPv6) stays closed even inside an allowlisted range.
    await blocked(g.resolve("fd00:ec2::254", 80));
    expect(await g.resolve("fd00::5", 80)).toHaveLength(1);
  });

  it("a Docker endpoint is always refused, even when its private range is allowlisted, with a clear reason", async () => {
    const protect = [...dockerEndpointTargets("tcp://socket-proxy:2375", "the Docker endpoint Rampart uses (DOCKER_HOST)")];
    const { g } = guard({ dns: { "socket-proxy": ["172.18.0.2"], "alias.lan": ["172.18.0.2"] }, allow: ["172.16.0.0/12"], protect });
    // By address and port, by name, and by another name for the same address.
    expect(await blocked(g.resolve("172.18.0.2", 2375))).toBe("Blocked: 172.18.0.2:2375 is the Docker endpoint Rampart uses (DOCKER_HOST)");
    expect(await blocked(g.resolve("socket-proxy", 2375))).toBe("Blocked: socket-proxy:2375 is the Docker endpoint Rampart uses (DOCKER_HOST)");
    await blocked(g.resolve("alias.lan", 2375));
    await blocked(g.resolve("[::ffff:172.18.0.2]", 2375));
    // The same host on another port is just an allowlisted private address.
    expect(await g.resolve("172.18.0.2", 8080)).toEqual([{ address: "172.18.0.2", family: 4, allowlisted: true }]);
  });

  it("re-reads the protected targets on every check (a new environment is covered at once)", async () => {
    const targets: ProtectedTarget[] = [];
    const { g } = guard({ allow: ["10.0.0.0/8"], protect: targets });
    expect(await g.resolve("10.0.0.9", 2376)).toHaveLength(1);
    targets.push(...dockerEndpointTargets("tcp://10.0.0.9", 'the Docker endpoint of environment "edge"'));
    expect(await blocked(g.resolve("10.0.0.9", 2376))).toMatch(/environment "edge"/);
    await blocked(g.resolve("10.0.0.9", 2375));
  });

  it("Rampart's own addresses: every port in a container, its listening ports outside one", () => {
    const interfaces = { eth0: [{ address: "172.18.0.5", netmask: "255.255.0.0", family: "IPv4", mac: "", internal: false, cidr: null }] } as unknown as NodeJS.Dict<import("node:os").NetworkInterfaceInfo[]>;
    expect(selfTargets({ inContainer: true, ports: [9443], interfaces })).toEqual([{ host: "172.18.0.5", port: null, label: "one of Rampart's own addresses" }]);
    expect(selfTargets({ inContainer: false, ports: [3000, 9443], interfaces }).map((t) => t.port)).toEqual([3000, 9443]);
    expect(dockerEndpointTargets("unix:///var/run/docker.sock", "x")).toEqual([]);
  });

  it("the container's own address is refused whatever the allowlist says", async () => {
    const protect = selfTargets({ inContainer: true, ports: [], interfaces: { eth0: [{ address: "172.18.0.5" }] } as never });
    const { g } = guard({ allow: ["172.16.0.0/12"], protect, dns: { rampart: ["172.18.0.5"] } });
    expect(await blocked(g.resolve("rampart", 9443))).toMatch(/Rampart's own addresses/);
  });
});

// ---------------------------------------------------------------- HTTP through the guard

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  servers = [];
});

async function mock(handler: (req: IncomingMessage, body: string, res: ServerResponse) => void) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => handler(req, body, res));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

const failure = async (p: Promise<unknown>) => {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OutboundError);
  return error as OutboundError;
};

describe("guarded HTTP", () => {
  it("can't address a unix socket, such as an agent environment's local Docker endpoint", async () => {
    const { g } = guard({ allow: ["0.0.0.0/0"] });
    // Agent endpoints are <data>/agents/<id>.sock: only TCP to a checked address is ever opened.
    for (const url of ["http+unix://%2Fdata%2Fagents%2Fx.sock/_ping", "unix:///data/agents/x.sock", "file:///data/agents/x.sock"]) {
      const e = await failure(guardedRequest(g, { url, body: "{}" }));
      expect(e.message).toMatch(/must be http or https|isn't valid/);
      expect(e.retryable).toBe(false);
    }
  });

  it("refuses a loopback target before connecting", async () => {
    let hits = 0;
    const port = await mock((_q, _b, res) => {
      hits += 1;
      res.end("ok");
    });
    const { g } = guard();
    const e = await failure(guardedRequest(g, { url: `http://127.0.0.1:${port}/`, body: "{}" }));
    expect(e.message).toMatch(/loopback/);
    expect(e.retryable).toBe(false);
    expect(hits).toBe(0);
  });

  it("follows a 307 to an allowed place and re-posts the body", async () => {
    const seen: string[] = [];
    const port = await mock((req, body, res) => {
      seen.push(`${req.method} ${req.url} ${body}`);
      if (req.url === "/start") {
        res.writeHead(307, { location: "/final" });
        res.end();
      } else res.end("done");
    });
    const { g } = guard({ testAllow: (a, p) => a === "127.0.0.1" && p === port });
    const res = await guardedRequest(g, { url: `http://127.0.0.1:${port}/start`, body: '{"x":1}', headers: { "content-type": "application/json" } });
    expect(res).toMatchObject({ status: 200, body: "done" });
    expect(seen).toEqual(['POST /start {"x":1}', 'POST /final {"x":1}']);
  });

  it("never follows a redirect to a blocked address (metadata, loopback, a name resolving to private)", async () => {
    let target = "";
    const port = await mock((_req, _body, res) => {
      res.writeHead(307, { location: target });
      res.end();
    });
    const { g } = guard({ testAllow: (a, p) => a === "127.0.0.1" && p === port, dns: { "internal.example": ["10.1.2.3"] } });
    for (const [to, why] of [
      ["http://169.254.169.254/latest/meta-data/", /link-local/],
      ["http://[::1]:8080/", /loopback/],
      ["http://internal.example/hook", /internal\.example:80 \(10\.1\.2\.3\) is a private address/],
      [`http://127.0.0.1:${port + 1}/`, /loopback/],
    ] as const) {
      target = to;
      const e = await failure(guardedRequest(g, { url: `http://127.0.0.1:${port}/`, body: "{}" }));
      expect(e.message).toMatch(why);
    }
  });

  it("301/302/303 fail with where they pointed; at most 3 redirects; no https -> http", async () => {
    let status = 302;
    let location = "https://elsewhere.example/x?token=abc";
    const port = await mock((_req, _body, res) => {
      res.writeHead(status, { location });
      res.end();
    });
    const { g } = guard({ testAllow: (a, p) => a === "127.0.0.1" && p === port });
    const e = await failure(guardedRequest(g, { url: `http://127.0.0.1:${port}/` }));
    // Only the origin: a query string may hold a token.
    expect(e.message).toBe("Redirected (302) to https://elsewhere.example: update the URL");
    status = 308;
    location = "/again";
    expect((await failure(guardedRequest(g, { url: `http://127.0.0.1:${port}/` }))).message).toMatch(/Too many redirects/);
  });

  it("drops credentials when a redirect changes origin", async () => {
    const auth: (string | undefined)[] = [];
    const port2 = await mock((req, _b, res) => {
      auth.push(req.headers.authorization);
      res.end("ok");
    });
    const port1 = await mock((req, _b, res) => {
      auth.push(req.headers.authorization);
      res.writeHead(307, { location: `http://127.0.0.1:${port2}/` });
      res.end();
    });
    const { g } = guard({ testAllow: (a) => a === "127.0.0.1" });
    await guardedRequest(g, { url: `http://127.0.0.1:${port1}/`, headers: { authorization: "Bearer t0ken" }, sensitiveHeaders: ["authorization"], body: "{}" });
    expect(auth).toEqual(["Bearer t0ken", undefined]);
  });

  it("caps the response size and times out", async () => {
    const port = await mock((req, _b, res) => {
      if (req.url === "/big") res.end("x".repeat(200_000));
      // /slow never answers
    });
    const { g } = guard({ testAllow: (a, p) => a === "127.0.0.1" && p === port });
    expect((await guardedRequest(g, { url: `http://127.0.0.1:${port}/big`, method: "GET" })).body.length).toBeLessThanOrEqual(64 * 1024);
    const e = await failure(guardedRequest(g, { url: `http://127.0.0.1:${port}/slow`, method: "GET", timeoutMs: 200 }));
    expect(e).toMatchObject({ retryable: true, message: "Timed out after 0 s" });
  });

  it("refuses URLs with credentials and other schemes", async () => {
    const { g } = guard();
    expect((await failure(guardedRequest(g, { url: "http://user:pass@example.com/" }))).message).toMatch(/credentials/);
    expect((await failure(guardedRequest(g, { url: "file:///etc/passwd" }))).message).toMatch(/http or https/);
    expect((await failure(guardedRequest(g, { url: "gopher://example.com/" }))).message).toMatch(/http or https/);
  });
});
