import { describe, expect, it } from "vitest";
import type { Listener } from "../env.ts";
import type { DockerClient } from "../modules/environments/docker.ts";
import { detectPublicAddress, setupBanner } from "./public-address.ts";

const LISTENERS: Listener[] = [
  { name: "internal", host: "127.0.0.1", port: 3000, tls: false },
  { name: "https", host: "0.0.0.0", port: 9443, tls: true },
];
const docker = (opts: { bindings?: unknown; name?: string; os?: string; fail?: boolean }) =>
  ({
    info: async () => {
      if (opts.fail) throw new Error("down");
      return { Name: opts.name ?? "nas", OperatingSystem: opts.os ?? "Ubuntu 24.04 LTS" };
    },
    getContainer: () => ({
      inspect: async () => {
        if (opts.fail) throw new Error("down");
        return { HostConfig: { PortBindings: opts.bindings ?? { "9443/tcp": [{ HostIp: "", HostPort: "9443" }] } } };
      },
    }),
  }) as unknown as DockerClient;
const detect = (d: DockerClient | null, extra: Partial<Parameters<typeof detectPublicAddress>[0]> = {}) =>
  detectPublicAddress({ pinnedUrl: null, listeners: LISTENERS, selfContainerId: "abc", docker: d, hostname: "abc123", ...extra });

describe("detectPublicAddress", () => {
  it("in Docker: the host's name and the published port, flagged as a guess", async () => {
    expect(await detect(docker({}))).toEqual({ origin: "https://nas:9443", guessed: true, names: ["nas", "localhost", "127.0.0.1", "::1"] });
    expect((await detect(docker({ bindings: { "9443/tcp": [{ HostIp: "0.0.0.0", HostPort: "8443" }] } }))).origin).toBe("https://nas:8443");
  });

  it("a port bound to one address is that address; to loopback, localhost", async () => {
    expect(await detect(docker({ bindings: { "9443/tcp": [{ HostIp: "192.168.1.20", HostPort: "9443" }] } }))).toMatchObject({ origin: "https://192.168.1.20:9443", guessed: false });
    expect(await detect(docker({ bindings: { "9443/tcp": [{ HostIp: "127.0.0.1", HostPort: "9443" }] } }))).toMatchObject({ origin: "https://localhost:9443", guessed: false });
    expect((await detect(docker({ bindings: { "9443/tcp": [{ HostIp: "::1", HostPort: "9443" }] } }))).origin).toBe("https://localhost:9443");
  });

  it("Docker Desktop: localhost (its VM's name doesn't resolve from the desktop)", async () => {
    expect(await detect(docker({ name: "docker-desktop", os: "Docker Desktop" }))).toMatchObject({ origin: "https://localhost:9443", guessed: false });
  });

  it("falls back to localhost when Docker can't tell, and uses BETTER_AUTH_URL when set", async () => {
    expect(await detect(docker({ fail: true }))).toMatchObject({ origin: "https://localhost:9443", guessed: true });
    expect(await detect(null)).toMatchObject({ origin: "https://localhost:9443", guessed: true });
    expect(await detect(docker({}), { pinnedUrl: "https://rampart.example.com/" })).toEqual({
      origin: "https://rampart.example.com",
      guessed: false,
      names: ["rampart.example.com", "localhost", "127.0.0.1", "::1"],
    });
  });

  it("outside Docker: localhost when listening on loopback (development), else this machine's name", async () => {
    const dev: Listener[] = [{ name: "internal", host: "127.0.0.1", port: 3000, tls: false }];
    expect(await detect(null, { selfContainerId: null, hostname: "laptop", listeners: dev })).toMatchObject({ origin: "http://localhost:3000", guessed: false });
    expect(await detect(null, { selfContainerId: null, hostname: "server1" })).toMatchObject({ origin: "https://server1:9443", guessed: true, names: ["server1", "localhost", "127.0.0.1", "::1", "server1"] });
  });
});

describe("setupBanner", () => {
  it("prints a ready-to-open link with the token in the fragment, and a hint when the host is a guess", () => {
    const lines = setupBanner({ origin: "https://nas:9443", guessed: true, names: [] }, "TOKEN123", { selfSigned: true });
    expect(lines).toContain("    https://nas:9443/setup#token=TOKEN123");
    expect(lines.join("\n")).toMatch(/If nas doesn't resolve from your browser, use this server's IP address/);
    expect(lines.join("\n")).toMatch(/self-signed/);
    const local = setupBanner({ origin: "https://localhost:9443", guessed: true, names: [] }, "T", { selfSigned: false }).join("\n");
    expect(local).toMatch(/Not on this machine\?/);
    expect(local).not.toMatch(/self-signed/);
    expect(setupBanner({ origin: "https://r.example.com", guessed: false, names: [] }, "T", { selfSigned: false }).join("\n")).not.toMatch(/IP address/);
  });
});
