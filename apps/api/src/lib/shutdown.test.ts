import type { Db } from "@rampart/db";
import { WS_CLOSE } from "@rampart/shared";
import { afterEach, describe, expect, it } from "vitest";
import { waitFor } from "../test/docker-frames.ts";
import { createHarness, FakeEngine, onlineDocker } from "../test/harness.ts";
import { createShutdown } from "./shutdown.ts";

const SOCK = "unix:///var/run/a.sock";
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (stops.length) await stops.pop()?.();
});

const opened = <T extends { status: number }>(r: T) => {
  if (r.status !== 101) throw new Error(`expected an open socket, got ${r.status}`);
  return r as Extract<T, { status: 101 }> & { ws: import("ws").WebSocket; json: any[]; closed: Promise<{ code: number; reason: string }> };
};

async function setup() {
  const h = createHarness();
  const engine = new FakeEngine();
  const web = engine.add({ name: "web", image: "shop:1" });
  h.docker.set(SOCK, onlineDocker({}, engine));
  const env = h.environments.create({ name: "alpha", endpoint: SOCK });
  await h.createUser("admin@example.com", [{ role: "admin" }]);
  const { cookie } = await h.login("admin@example.com");
  const server = await h.listen();
  stops.push(server.close);
  const url = (kind: "logs" | "exec") => `${server.ws}/ws/environments/${env.id}/containers/${web}/${kind}`;

  /** Records what happens to the database, in order, without closing the harness's real one. */
  const events: string[] = [];
  let auditAtClose: ReturnType<typeof h.auditRows> = [];
  const db = {
    $client: {
      pragma: (p: string) => events.push(`pragma ${p}`),
      close: () => {
        events.push("db.close");
        auditAtClose = h.auditRows();
      },
    },
  } as unknown as Db;
  const exits: number[] = [];
  const log: string[] = [];
  const base = {
    servers: [server.server],
    stopBackground: () => void events.push("background"),
    sockets: h.sockets,
    scanner: h.scanner,
    jobs: [h.stacks.jobs, h.images.jobs],
    ui: { stop: async () => void events.push("ui.stop") },
    db,
    exit: (code: number) => {
      events.push(`exit ${code}`);
      exits.push(code);
    },
    log: (l: string) => log.push(l),
  };
  return { h, cookie, url, server, base, events, exits, log, auditAtClose: () => auditAtClose };
}

describe("graceful shutdown", () => {
  it("closes sockets with a reason, ends exec sessions (api_shutdown), writes the audit before closing the DB, exits 0", async () => {
    const { h, cookie, url, server, base, events, exits, log, auditAtClose } = await setup();
    const logs = opened(await h.openSocket(url("logs"), { cookie }));
    const exec = opened(await h.openSocket(url("exec"), { cookie }));
    await waitFor(() => exec.json.some((m) => m.type === "ready"), 3000, "exec ready");

    const shutdown = createShutdown(base);
    const started = Date.now();
    const done = shutdown("SIGTERM");
    // A second signal doesn't start a second shutdown.
    expect(shutdown("SIGINT")).toBe(done);
    await done;
    expect(Date.now() - started).toBeLessThan(5_000);

    // Sockets: a clear reason for each.
    expect(await logs.closed).toEqual({ code: WS_CLOSE.serverShutdown, reason: "server_shutdown" });
    expect(await exec.closed).toEqual({ code: WS_CLOSE.serverShutdown, reason: "api_shutdown" });
    expect(exec.json.find((m) => m.type === "ended")).toMatchObject({ reason: "api_shutdown" });

    // The exec audit trail was written before the database closed.
    const ended = auditAtClose().filter((r) => r.action === "exec.ended");
    expect(ended).toHaveLength(1);
    expect(ended[0]?.metadata).toMatchObject({ reason: "api_shutdown", cleaned: true });

    // Order: background work, then the UI, then the WAL checkpoint and close, then exit 0 (once).
    expect(events).toEqual(["background", "ui.stop", "pragma wal_checkpoint(TRUNCATE)", "db.close", "exit 0"]);
    expect(exits).toEqual([0]);
    expect(log).toContain("[api] SIGINT received again: already shutting down");
    expect(log.at(-1)).toMatch(/^\[api\] shutdown complete in \d+ ms$/);

    // No new connections.
    await expect(fetch(`${server.ws.replace("ws:", "http:")}/api/health`)).rejects.toThrow();
  });

  it("a step that hangs is cut off at its cap; shutdown still finishes with exit 0", async () => {
    const { base, exits, log } = await setup();
    const shutdown = createShutdown({
      ...base,
      scanner: { stop: () => new Promise<void>(() => {}) },
      ui: { stop: () => new Promise<void>(() => {}) },
      limits: { work: 100, ui: 100 },
    });
    const started = Date.now();
    await shutdown("SIGTERM");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(exits).toEqual([0]);
    expect(log.some((l) => /didn't stop in time/.test(l))).toBe(true);
  });

  it("past the overall budget it exits 1 without waiting", async () => {
    const { base, exits } = await setup();
    const shutdown = createShutdown({
      ...base,
      sockets: { closeAll: () => new Promise<void>(() => {}) },
      limits: { sockets: 2_000 },
      budgetMs: 100,
    });
    void shutdown("SIGTERM");
    await waitFor(() => exits.length > 0, 1_000, "deadline exit");
    expect(exits[0]).toBe(1);
  });

  it("stops the scanner before the background work closes the agents' tunnels", async () => {
    const { base, events } = await setup();
    const scanner = { stop: async () => void events.push("scanner") };
    await createShutdown({ ...base, scanner })("SIGTERM");
    expect(events.slice(0, 2)).toEqual(["scanner", "background"]);
  });
});
