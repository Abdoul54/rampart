import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHarness,
  errno,
  FAKE_INFO,
  FAKE_VERSION,
  failingDocker,
  onlineDocker,
} from "../../test/harness.ts";
import { classifyDockerError, DOCKER_TIMEOUT_MS } from "./docker.ts";
import { probeDocker, toHostInfo } from "./health.ts";

const SOCK = "unix:///var/run/docker.sock";

afterEach(() => {
  vi.useRealTimers();
});

describe("toHostInfo()", () => {
  it("keeps only whitelisted host facts", () => {
    const host = toHostInfo(FAKE_VERSION, FAKE_INFO);
    expect(host).toEqual({
      dockerVersion: "29.10.1",
      apiVersion: "1.57",
      os: "Ubuntu 24.04 LTS",
      osType: "linux",
      kernel: "6.8.0",
      architecture: "x86_64",
      cpus: 8,
      memoryBytes: 16_000_000_000,
      containers: { total: 5, running: 3, paused: 0, stopped: 2 },
      images: 12,
    });
    const text = JSON.stringify(host);
    for (const secret of ["hunter2", "proxy.internal", "prod-db-host-07", "/var/lib/docker", "registry.internal"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("tolerates missing or malformed fields", () => {
    const host = toHostInfo({}, { NCPU: "lots", Containers: null, OperatingSystem: 42 });
    expect(host.cpus).toBe(0);
    expect(host.os).toBe("");
    expect(host.containers.total).toBe(0);
  });
});

describe("probeDocker()", () => {
  it("reports online with host info and latency", async () => {
    const snap = await probeDocker(onlineDocker());
    expect(snap.status).toBe("online");
    expect(snap.error).toBeNull();
    expect(snap.host?.images).toBe(12);
    expect(snap.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it.each([
    ["EACCES", errno("EACCES"), "permission_denied"],
    ["ECONNREFUSED", errno("ECONNREFUSED"), "unreachable"],
    ["ENOENT (no socket)", errno("ENOENT"), "unreachable"],
    ["socket proxy 403", Object.assign(new Error("(HTTP code 403) forbidden"), { statusCode: 403 }), "permission_denied"],
    ["other HTTP server", Object.assign(new Error("(HTTP code 404) not found"), { statusCode: 404 }), "not_docker"],
  ])("classifies %s", async (_label, error, code) => {
    const snap = await probeDocker(failingDocker(error));
    expect(snap).toMatchObject({ status: "offline", host: null, error: { code } });
  });

  it("flags endpoints that answer but aren't Docker", async () => {
    const snap = await probeDocker(onlineDocker({ ping: async () => "<html>hello</html>" }));
    expect(snap.error?.code).toBe("not_docker");
  });

  it("times out a hanging daemon", async () => {
    vi.useFakeTimers();
    const pending = probeDocker(onlineDocker({ ping: () => new Promise(() => {}) }));
    await vi.advanceTimersByTimeAsync(DOCKER_TIMEOUT_MS + 1);
    expect((await pending).error?.code).toBe("timeout");
  });

  it("classifies dockerode's own socket timeout as timeout", () => {
    expect(classifyDockerError(new Error("socket timeout")).code).toBe("timeout");
  });
});

describe("HealthMonitor", () => {
  it("records online status and lastSeenAt, and keeps lastSeenAt when the host goes offline", async () => {
    const h = createHarness();
    h.docker.set(SOCK, onlineDocker());
    const env = h.environments.create({ name: "local", endpoint: SOCK });
    await h.monitor.check(env);
    const online = h.environments.require(env.id);
    expect(online.status).toBe("online");
    expect(online.lastSeenAt?.getTime()).toBe(h.clock.now);

    const seenAt = h.clock.now;
    h.clock.now += 30_000;
    h.docker.set(SOCK, failingDocker(errno("ECONNREFUSED")));
    await h.monitor.check(env);
    const offline = h.environments.require(env.id);
    expect(offline.status).toBe("offline");
    expect(offline.lastSeenAt?.getTime()).toBe(seenAt);
    expect(h.monitor.snapshot(env)?.error?.code).toBe("unreachable");
  });

  it("runs at most one check per environment at a time", async () => {
    const h = createHarness();
    let pings = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    h.docker.set(SOCK, onlineDocker({ ping: async () => { pings++; await gate; return "OK"; } }));
    const env = h.environments.create({ name: "local", endpoint: SOCK }); // create() starts a check
    const [a, b] = [h.monitor.check(env), h.monitor.check(env)];
    release();
    await Promise.all([a, b]);
    expect(pings).toBe(1);
  });

  it("drops a result if the endpoint changed while the check was running", async () => {
    const h = createHarness();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    h.docker.set(SOCK, onlineDocker({ ping: async () => { await gate; return "OK"; } }));
    const env = h.environments.create({ name: "local", endpoint: SOCK });
    const stale = h.monitor.check(env);

    h.environments.update(env.id, { endpoint: "tcp://elsewhere:2375" }); // unreachable
    release();
    await stale;
    await h.monitor.check(h.environments.require(env.id));

    const row = h.environments.require(env.id);
    expect(row.status).toBe("offline");
    expect(row.lastSeenAt).toBeNull();
    expect(h.monitor.snapshot(row)?.error?.code).toBe("unreachable");
  });

  it("reuses one Docker client per environment until its endpoint changes", async () => {
    const h = createHarness();
    h.docker.set(SOCK, onlineDocker());
    const env = h.environments.create({ name: "local", endpoint: SOCK });
    await h.monitor.check(env);
    await h.monitor.check(env);
    await h.monitor.checkAll();
    expect(h.docker.created.filter((e) => e === SOCK)).toHaveLength(1);

    h.environments.update(env.id, { endpoint: "tcp://other:2375" });
    await h.monitor.check(h.environments.require(env.id));
    expect(h.docker.created).toContain("tcp://other:2375");
  });

  it("checks every environment on a 30 s schedule", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.docker.set(SOCK, onlineDocker());
    h.environments.create({ name: "a", endpoint: SOCK });
    h.environments.create({ name: "b", endpoint: "tcp://b:2375" });
    const spy = vi.spyOn(h.monitor, "check");
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(spy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(spy).toHaveBeenCalledTimes(4);
    h.monitor.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(spy).toHaveBeenCalledTimes(4);
  });
});

describe("first-run detection", () => {
  it("creates 'local' when the default socket answers", async () => {
    const h = createHarness();
    h.docker.set(SOCK, onlineDocker());
    const row = await h.environments.detectLocal(undefined);
    expect(row).toMatchObject({ name: "local", endpoint: SOCK });
  });

  it("prefers DOCKER_HOST (e.g. the socket proxy)", async () => {
    const h = createHarness();
    h.docker.set("tcp://socket-proxy:2375", onlineDocker());
    const row = await h.environments.detectLocal("tcp://socket-proxy:2375");
    expect(row?.endpoint).toBe("tcp://socket-proxy:2375");
  });

  it("creates nothing when Docker is unreachable or environments already exist", async () => {
    const h = createHarness();
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await h.environments.detectLocal(undefined)).toBeNull();
    h.docker.set(SOCK, onlineDocker());
    h.environments.create({ name: "mine", endpoint: SOCK });
    expect(await h.environments.detectLocal(undefined)).toBeNull();
    expect(h.environments.list().map((e) => e.name)).toEqual(["mine"]);
  });
});
