/**
 * The tunnel against a real Docker Engine: dockerode, the docker CLI and
 * docker compose through a local endpoint, an agent, and a throwaway
 * daemon. Run with scripts/test-docker.sh (starts docker:dind and sets
 * RAMPART_TUNNEL_TEST_DOCKER); skipped otherwise.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LocalEndpoint } from "./rampart-side.ts";
import { connectPair, localEndpoint, type Pair } from "./test-support/pair.ts";

const target = process.env.RAMPART_TUNNEL_TEST_DOCKER;
const IMAGE = "alpine:3.22";
const LABEL = { "rampart.test": "tunnel" };

function tcp(url: string): { host: string; port: number } {
  const parsed = new URL(url.replace(/^tcp:/, "http:"));
  return { host: parsed.hostname, port: Number(parsed.port) };
}

async function hashStream(stream: NodeJS.ReadableStream): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** Run the docker CLI against a local endpoint; never throws, returns its exit code and output. */
async function cli(endpoint: LocalEndpoint, args: string[], cwd?: string): Promise<{ code: number | null; out: string }> {
  const config = await mkdtemp(join(tmpdir(), "rampart-cli-"));
  await writeFile(join(config, "config.json"), "{}");
  const child = spawn("docker", args, {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: config, DOCKER_CONFIG: config, DOCKER_HOST: `unix://${endpoint.path}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr.on("data", (d: Buffer) => (out += d.toString()));
  const [code] = (await once(child, "close")) as [number | null];
  await rm(config, { recursive: true, force: true });
  return { code, out };
}

describe.skipIf(!target)("through a real Docker Engine", { timeout: 180_000 }, () => {
  const direct = new Docker(target ? tcp(target) : {});
  let full: { endpoint: LocalEndpoint; cleanup: () => Promise<void>; pair: Pair };
  let readOnly: { endpoint: LocalEndpoint; cleanup: () => Promise<void>; pair: Pair };
  const tunneled = () => new Docker({ socketPath: full.endpoint.path });
  let containerId = "";

  beforeAll(async () => {
    const make = async (mode: "full" | "read-only", label: string) => {
      const { endpoint, cleanup } = await localEndpoint(label);
      const pair = await connectPair({ docker: tcp(target ?? ""), mode });
      endpoint.attach(pair.client);
      return { endpoint, cleanup, pair };
    };
    full = await make("full", "edge");
    readOnly = await make("read-only", "edge-ro");
  });

  afterAll(async () => {
    const leftovers = await direct.listContainers({ all: true, filters: { label: ["rampart.test=tunnel"] } }).catch(() => []);
    await Promise.all(leftovers.map((c) => direct.getContainer(String(c.Id)).remove({ force: true }).catch(() => {})));
    for (const side of [full, readOnly]) {
      await side?.pair.close();
      await side?.cleanup();
    }
  });

  it("answers ping, version and info like the daemon itself", async () => {
    expect(String(await tunneled().ping())).toBe("OK");
    const [viaTunnel, viaDirect] = await Promise.all([tunneled().info(), direct.info()]);
    expect(viaTunnel.ID).toBe(viaDirect.ID);
    expect((await tunneled().version()).ApiVersion).toBe((await direct.version()).ApiVersion);
  });

  it("pulls an image, streaming progress", async () => {
    const stream = await tunneled().pull(IMAGE);
    await new Promise<void>((resolve, reject) => tunneled().modem.followProgress(stream, (error) => (error ? reject(error) : resolve())));
    expect(await direct.getImage(IMAGE).inspect()).toMatchObject({ RepoTags: expect.arrayContaining([IMAGE]) });
    expect(full.pair.logs.some((l) => l.method === "POST" && l.path?.endsWith("/images/create") && l.status === 200)).toBe(true);
  });

  it("creates and starts a container, then reads its logs, stats and processes", async () => {
    const container = await tunneled().createContainer({
      Image: IMAGE,
      Cmd: ["sh", "-c", "echo hello-from-tunnel; while true; do sleep 1; done"],
      Labels: LABEL,
    });
    containerId = container.id;
    await container.start();
    await expect.poll(async () => String(await container.logs({ stdout: true, stderr: true, follow: false })), { timeout: 10_000 }).toContain(
      "hello-from-tunnel",
    );
    const followed = (await container.logs({ stdout: true, follow: true })) as unknown as Duplex;
    const [chunk] = (await once(followed, "data")) as [Buffer];
    expect(chunk.toString()).toContain("hello-from-tunnel");
    followed.destroy();
    expect(await container.stats({ stream: false })).toHaveProperty("memory_stats");
    expect((await container.top({})) as { Processes: unknown[] }).toHaveProperty("Processes");
  });

  it("runs an interactive exec: stdin in, output out, exit code", async () => {
    const container = tunneled().getContainer(containerId);
    const exec = await container.exec({ Cmd: ["sh", "-c", "read x; echo got:$x"], AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: false });
    const stream = (await exec.start({ hijack: true, stdin: true })) as Duplex;
    let output = "";
    stream.on("data", (c: Buffer) => (output += c.toString("latin1")));
    stream.write("abc\n");
    await once(stream, "end");
    expect(output).toContain("got:abc");
    expect(await exec.inspect()).toMatchObject({ ExitCode: 0, Running: false });
  });

  it("works with the docker CLI: ps, exec, and run (attach)", async () => {
    const ps = await cli(full.endpoint, ["ps", "--format", "{{.ID}}"]);
    expect(ps).toMatchObject({ code: 0 });
    expect(containerId.startsWith(ps.out.trim().split("\n")[0] ?? "-")).toBe(true);
    expect(await cli(full.endpoint, ["exec", containerId, "echo", "cli-exec"])).toEqual({ code: 0, out: "cli-exec\n" });
    expect(await cli(full.endpoint, ["run", "--rm", "--label", "rampart.test=tunnel", IMAGE, "echo", "cli-run"])).toEqual({ code: 0, out: "cli-run\n" });
  });

  it("streams events as they happen", async () => {
    const events = (await tunneled().getEvents({ filters: { container: [containerId] } })) as unknown as Duplex;
    const seen: string[] = [];
    events.on("data", (c: Buffer) => {
      for (const line of c.toString().split("\n").filter(Boolean)) seen.push((JSON.parse(line) as { Action: string }).Action);
    });
    await tunneled().getContainer(containerId).stop({ t: 1 });
    await expect.poll(() => seen, { timeout: 10_000 }).toContain("die");
    events.destroy();
  });

  it("exports an image byte for byte", async () => {
    const [viaTunnel, viaDirect] = await Promise.all([
      tunneled().getImage(IMAGE).get().then(hashStream),
      direct.getImage(IMAGE).get().then(hashStream),
    ]);
    expect(viaTunnel.bytes).toBeGreaterThan(1_000_000);
    expect(viaTunnel).toEqual(viaDirect);
  });

  it("runs docker compose up, ps and down", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rampart-compose-"));
    await writeFile(
      join(dir, "compose.yml"),
      `services:\n  web:\n    image: ${IMAGE}\n    command: ["sh", "-c", "while true; do sleep 1; done"]\n    labels:\n      rampart.test: tunnel\n`,
    );
    const compose = (...args: string[]) => cli(full.endpoint, ["compose", "-p", "tunneltest", ...args], dir);
    expect(await compose("up", "-d", "--quiet-pull")).toMatchObject({ code: 0 });
    const ps = await compose("ps", "--format", "{{.Service}} {{.State}}");
    expect(ps.out.trim()).toBe("web running");
    expect(await compose("down", "--remove-orphans")).toMatchObject({ code: 0 });
    await rm(dir, { recursive: true, force: true });
  });

  describe("a read-only agent", () => {
    const ro = () => new Docker({ socketPath: readOnly.endpoint.path });

    it("serves reads", async () => {
      expect((await ro().listContainers({ all: true })).map((c) => c.Id)).toContain(containerId);
      expect(await ro().getContainer(containerId).inspect()).toMatchObject({ Id: containerId });
      expect(String(await ro().getContainer(containerId).logs({ stdout: true, follow: false }))).toContain("hello-from-tunnel");
      expect((await ro().getImage(IMAGE).get().then(hashStream)).bytes).toBeGreaterThan(1_000_000);
    });

    it("refuses changes from dockerode and the CLI, and Docker never sees them", async () => {
      await expect(ro().getContainer(containerId).start()).rejects.toMatchObject({ statusCode: 403 });
      await expect(ro().getContainer(containerId).remove({ force: true })).rejects.toMatchObject({ statusCode: 403 });
      const run = await cli(readOnly.endpoint, ["run", "--rm", IMAGE, "true"]);
      expect(run.code).not.toBe(0);
      expect(run.out).toContain("This agent is read-only");
      const exec = await cli(readOnly.endpoint, ["exec", containerId, "true"]);
      expect(exec.code).not.toBe(0);
      expect(exec.out).toContain("This agent is read-only");
      // Still there, still stopped.
      expect(await direct.getContainer(containerId).inspect()).toMatchObject({ State: { Running: false } });
      expect(readOnly.pair.logs.every((l) => l.outcome === "refused")).toBe(true);
      expect(readOnly.pair.logs.length).toBeGreaterThanOrEqual(4);
    });
  });
});
