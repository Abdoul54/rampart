import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_CLOSE, type AgentConnection, AgentConnectError, type AgentTunnel, type ConnectOptions, generateEd25519 } from "@rampart/tunnel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentConfig } from "./config.ts";
import { AgentRunner, nextStep, SLOW_RETRY_MS } from "./runner.ts";
import { AgentStore, generateKey } from "./state.ts";

const PIN = `sha256/${"A".repeat(43)}=`;
const ctx = { url: "https://rampart.example", random: () => 0 };
let dir: string;
let store: AgentStore;
const config: AgentConfig = { dataDir: "", mode: "read-only", docker: { socketPath: "/var/run/docker.sock" }, enroll: null };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rampart-agent-"));
  store = new AgentStore(dir);
  store.saveEnrollment(generateKey(), {
    version: 1,
    url: "https://rampart.example",
    environmentId: "env_1",
    environmentName: "edge",
    identityPublicKey: generateEd25519().publicKey,
    trust: { pins: [PIN] },
    enrolledAt: new Date(0).toISOString(),
    tokenId: "t".repeat(22),
  });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe("nextStep", () => {
  it("backs off on transient problems", () => {
    const network = nextStep({ kind: "error", error: new AgentConnectError("network", "ECONNREFUSED") }, 0, ctx);
    expect(network).toMatchObject({ state: "retrying", delayMs: 1_000 });
    expect(nextStep({ kind: "closed", code: 1006, reason: "" }, 3, { ...ctx, random: () => 1 }).delayMs).toBe(8_000);
    expect(nextStep({ kind: "closed", code: 1006, reason: "" }, 30, { ...ctx, random: () => 1 }).delayMs).toBe(60_000);
    expect(nextStep({ kind: "closed", code: AGENT_CLOSE.goingAway, reason: "" }, 0, ctx)).toMatchObject({ state: "retrying", delayMs: 1_000 });
  });

  it("waits for a person when only a person can fix it", () => {
    for (const code of [AGENT_CLOSE.revoked, AGENT_CLOSE.unauthorized, AGENT_CLOSE.identityChanged, AGENT_CLOSE.incompatible]) {
      const step = nextStep({ kind: "error", error: new AgentConnectError("refused", "no", { closeCode: code }) }, 0, ctx);
      expect(step, String(code)).toMatchObject({ state: "waiting", delayMs: SLOW_RETRY_MS });
    }
    expect(nextStep({ kind: "closed", code: AGENT_CLOSE.revoked, reason: "" }, 0, ctx).message).toMatch(/revoked/);
  });

  it("says which key Rampart presents when it doesn't match the pin", () => {
    const seen = `sha256/${"Z".repeat(43)}=`;
    const step = nextStep({ kind: "error", error: new AgentConnectError("pin_mismatch", "mismatch", { seenPin: seen }) }, 0, ctx);
    expect(step.state).toBe("waiting");
    expect(step.message).toContain(seen);
    expect(step.message).toContain("repin");
  });

  it("doesn't fight a copy of itself: replaced waits a minute", () => {
    expect(nextStep({ kind: "closed", code: AGENT_CLOSE.replaced, reason: "" }, 0, ctx).delayMs).toBeGreaterThanOrEqual(60_000);
    expect(nextStep({ kind: "closed", code: AGENT_CLOSE.rateLimited, reason: "" }, 0, ctx).delayMs).toBeGreaterThanOrEqual(30_000);
  });
});

function fakeConnection(): AgentConnection & { end: (code: number) => void } {
  let resolve!: (v: { code: number; reason: string }) => void;
  const closed = new Promise<{ code: number; reason: string }>((r) => (resolve = r));
  return { tunnel: {} as AgentTunnel, closed, close: () => resolve({ code: AGENT_CLOSE.goingAway, reason: "agent stopping" }), end: (code) => resolve({ code, reason: "" }) };
}

describe("AgentRunner", () => {
  it("reconnects after a drop, reports its status, and stops cleanly", async () => {
    const conns: ReturnType<typeof fakeConnection>[] = [];
    const seen: ConnectOptions[] = [];
    const lines: string[] = [];
    const connect = vi.fn(async (opts: ConnectOptions) => {
      seen.push(opts);
      const c = fakeConnection();
      conns.push(c);
      return c;
    });
    const runner = new AgentRunner({
      config,
      store,
      facts: async () => ({ version: "0.0.0", mode: "read-only", hostname: "edge-1" }),
      log: (l) => lines.push(l),
      connect,
      random: () => 0,
    });
    const done = runner.run();
    await vi.waitFor(() => expect(store.status()?.state).toBe("connected"));
    expect(seen[0]).toMatchObject({ environmentId: "env_1", mode: "read-only", trust: { pins: [PIN] } });
    conns[0]?.end(1006);
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2), { timeout: 3_000 });
    await vi.waitFor(() => expect(store.status()?.state).toBe("connected"));
    runner.stop();
    await done;
    expect(lines.some((l) => l.includes("connected to https://rampart.example"))).toBe(true);
  });

  it("saves pins Rampart pushes, and the next attempt uses them", async () => {
    const next = `sha256/${"C".repeat(43)}=`;
    const seen: ConnectOptions[] = [];
    let conn: ReturnType<typeof fakeConnection> | undefined;
    const runner = new AgentRunner({
      config,
      store,
      facts: async () => ({ version: "0.0.0", mode: "read-only", hostname: "" }),
      log: () => {},
      random: () => 0,
      connect: async (opts) => {
        seen.push(opts);
        if (seen.length === 1) await opts.onPins?.([next]);
        conn = fakeConnection();
        return conn;
      },
    });
    const done = runner.run();
    await vi.waitFor(() => expect(store.status()?.state).toBe("connected"));
    expect(store.state()?.trust).toEqual({ pins: [next] });
    conn?.end(1006);
    await vi.waitFor(() => expect(seen).toHaveLength(2), { timeout: 3_000 });
    expect(seen[1]?.trust).toEqual({ pins: [next] });
    runner.stop();
    await done;
  });

  it("reports a revocation once and waits instead of hammering Rampart", async () => {
    const lines: string[] = [];
    const connect = vi.fn(async () => {
      throw new AgentConnectError("refused", "revoked", { closeCode: AGENT_CLOSE.revoked });
    });
    const runner = new AgentRunner({ config, store, facts: async () => ({ version: "0", mode: "read-only", hostname: "" }), log: (l) => lines.push(l), connect });
    const done = runner.run();
    await vi.waitFor(() => expect(store.status()?.state).toBe("waiting"));
    const status = store.status();
    expect(status?.state === "waiting" && Date.parse(status.retryAt) - Date.now()).toBeGreaterThan(SLOW_RETRY_MS - 5_000);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(lines.filter((l) => l.includes("revoked"))).toHaveLength(1);
    runner.stop();
    await done;
  });

  it("logs every relayed change with a [relay] prefix", async () => {
    const lines: string[] = [];
    const runner = new AgentRunner({
      config: { ...config, mode: "full" },
      store,
      facts: async () => ({ version: "0", mode: "full", hostname: "" }),
      log: (l) => lines.push(l),
      connect: async (opts) => {
        opts.log?.({ stream: 3, method: "POST", path: "/containers/abc/stop", outcome: "relayed", status: 204, ms: 12 });
        return fakeConnection();
      },
    });
    const done = runner.run();
    await vi.waitFor(() => expect(lines.some((l) => l.startsWith("[relay] relayed stream=3 POST"))).toBe(true));
    runner.stop();
    await done;
  });

  it("stops when it isn't enrolled", async () => {
    const empty = new AgentStore(join(dir, "empty"));
    const connect = vi.fn();
    await new AgentRunner({ config, store: empty, facts: async () => ({ version: "0", mode: "full", hostname: "" }), log: () => {}, connect }).run();
    expect(connect).not.toHaveBeenCalled();
    expect(empty.status()?.state).toBe("not_enrolled");
  });
});
