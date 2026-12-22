import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseDockerHost } from "./config.ts";

const PIN = `sha256/${"A".repeat(43)}=`;
const IDENTITY = `SHA256:${"b".repeat(43)}`;
const TOKEN = `rpa_${"i".repeat(22)}.${"s".repeat(43)}`;

describe("config", () => {
  it("defaults: /data, full mode, the local socket, no enrollment", () => {
    expect(loadConfig({})).toEqual({ dataDir: "/data", mode: "full", docker: { socketPath: "/var/run/docker.sock" }, enroll: null });
  });

  it("reads read-only mode and a tcp DOCKER_HOST", () => {
    const config = loadConfig({ RAMPART_AGENT_MODE: "read-only", DOCKER_HOST: "tcp://socket-proxy:2375" });
    expect(config.mode).toBe("read-only");
    expect(config.docker).toEqual({ host: "socket-proxy", port: 2375 });
    expect(parseDockerHost("tcp://[::1]:2375")).toEqual({ host: "::1", port: 2375 });
  });

  it("refuses an unknown mode rather than falling back to full", () => {
    expect(() => loadConfig({ RAMPART_AGENT_MODE: "readonly" })).toThrow(ConfigError);
  });

  it("refuses odd DOCKER_HOST values", () => {
    for (const value of ["ssh://host", "unix://relative.sock", "tcp://host", "tcp://host:99999", "http://host:2375"]) {
      expect(() => parseDockerHost(value), value).toThrow(ConfigError);
    }
  });

  it("parses an enrollment with pins", () => {
    const config = loadConfig({ RAMPART_ENROLL_TOKEN: TOKEN, RAMPART_URL: "https://rampart.example:9443/", RAMPART_PIN: `${PIN}, ${PIN.replace("A", "B")}`, RAMPART_IDENTITY: IDENTITY });
    expect(config.enroll).toEqual({
      url: "https://rampart.example:9443",
      token: TOKEN,
      tokenId: "i".repeat(22),
      trust: { pins: [PIN, PIN.replace("A", "B")] },
      identityFingerprint: IDENTITY,
    });
  });

  it("parses an enrollment trusting the system CAs", () => {
    const config = loadConfig({ RAMPART_ENROLL_TOKEN: TOKEN, RAMPART_URL: "https://rampart.example", RAMPART_CA: "system", RAMPART_IDENTITY: IDENTITY });
    expect(config.enroll?.trust).toEqual({ system: true });
  });

  it("refuses enrollments it can't do safely", () => {
    const base = { RAMPART_ENROLL_TOKEN: TOKEN, RAMPART_URL: "https://rampart.example", RAMPART_PIN: PIN, RAMPART_IDENTITY: IDENTITY };
    const cases: Record<string, string | undefined>[] = [
      { ...base, RAMPART_URL: "http://rampart.example" },
      { ...base, RAMPART_URL: "https://rampart.example/path" },
      { ...base, RAMPART_URL: "https://user:pw@rampart.example" },
      { ...base, RAMPART_URL: undefined },
      { ...base, RAMPART_PIN: undefined },
      { ...base, RAMPART_PIN: "sha256/short" },
      { ...base, RAMPART_CA: "system" },
      { ...base, RAMPART_PIN: undefined, RAMPART_CA: "/etc/ssl/ca.pem" },
      { ...base, RAMPART_IDENTITY: undefined },
      { ...base, RAMPART_IDENTITY: "SHA256:short" },
      { ...base, RAMPART_PIN: Array.from({ length: 9 }, () => PIN).join(",") },
    ];
    for (const env of cases) expect(() => loadConfig(env), JSON.stringify(env)).toThrow(ConfigError);
  });

  it("never echoes a malformed token", () => {
    const secret = "rpa_almost-a-token-with-a-secret-in-it";
    try {
      loadConfig({ RAMPART_ENROLL_TOKEN: secret, RAMPART_URL: "https://rampart.example", RAMPART_PIN: PIN, RAMPART_IDENTITY: IDENTITY });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).not.toContain("secret");
    }
  });
});
