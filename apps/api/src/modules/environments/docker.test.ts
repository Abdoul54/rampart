import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDockerode, dockerodeOptions } from "./docker.ts";

describe("dockerodeOptions", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("a unix:// environment uses its socket even when DOCKER_HOST points at the socket proxy", () => {
    vi.stubEnv("DOCKER_HOST", "tcp://socket-proxy:2375");
    const modem = (new Docker(dockerodeOptions("unix:///data/agents/env_1.sock")) as unknown as { modem: Record<string, unknown> }).modem;
    expect(modem.socketPath).toBe("/data/agents/env_1.sock");
    expect(modem.host).toBeUndefined();
    expect(modem.port).toBeUndefined();
  });

  it("a tcp:// environment ignores DOCKER_HOST's socket and TLS files", () => {
    vi.stubEnv("DOCKER_HOST", "unix:///var/run/docker.sock");
    const modem = (new Docker(dockerodeOptions("tcp://10.0.0.5:2375")) as unknown as { modem: Record<string, unknown> }).modem;
    expect(modem).toMatchObject({ host: "10.0.0.5", port: 2375, protocol: "http" });
    expect(modem.socketPath).toBeUndefined();
    expect(modem.ca).toBeUndefined();
  });

  it("requests really go to the environment's socket, not DOCKER_HOST", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rampart-sock-"));
    const socketPath = join(dir, "docker.sock");
    const server: Server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ via: "environment socket", path: req.url }));
    });
    await new Promise<void>((r) => server.listen(socketPath, r));
    try {
      // Unreachable on purpose: if it were used, the call would fail.
      vi.stubEnv("DOCKER_HOST", "tcp://127.0.0.1:1");
      const client = createDockerode(`unix://${socketPath}`);
      await expect(client.version()).resolves.toMatchObject({ via: "environment socket" });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
