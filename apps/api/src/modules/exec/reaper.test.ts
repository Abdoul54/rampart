import { appendAuditRow } from "@bulkhead/db";
import { describe, expect, it } from "vitest";
import { createHarness, errno, FakeEngine, failingDocker, onlineDocker } from "../../test/harness.ts";
import { reapOrphanedExecSessions } from "./reaper.ts";

const SOCK = "unix:///var/run/a.sock";
const DOWN = "unix:///var/run/down.sock";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function started(h: ReturnType<typeof createHarness>, envId: string, containerId: string, session: string) {
  appendAuditRow(h.db, {
    action: "exec.started",
    userId: "user-1",
    targetType: "container",
    targetRef: containerId,
    envId,
    ip: null,
    metadata: { status: 200, session, shell: "sh", user: "(container default)", name: "web", image: "shop:1" },
  });
}

describe("startup reaper (exec sessions without exec.ended)", () => {
  it("kills only the orphaned sessions' processes and closes their audit trail", async () => {
    const h = createHarness();
    const engine = new FakeEngine();
    const web = engine.add({ name: "web" });
    const other = engine.add({ name: "other" });
    h.docker.set(SOCK, onlineDocker({}, engine));
    const env = h.environments.create({ name: "alpha", endpoint: SOCK });

    started(h, env.id, web, uuid(1)); // orphan, container running
    started(h, env.id, web, uuid(2)); // ended normally
    appendAuditRow(h.db, { action: "exec.ended", userId: "user-1", targetType: "container", targetRef: web, envId: env.id, ip: null, metadata: { session: uuid(2), reason: "client_closed" } });
    started(h, env.id, "gone-container", uuid(3)); // orphan, container removed

    const result = await reapOrphanedExecSessions({ db: h.db, environments: h.environments, clients: h.clients });
    expect(result).toEqual({ reaped: 2, pending: 0 });

    // One targeted cleanup, in the right container, by marker (no PID after a restart), as root.
    const cleanups = engine.cleanups();
    expect(cleanups).toHaveLength(1);
    expect(cleanups[0]).toMatchObject({ containerId: web, opts: { User: "0" } });
    expect(cleanups[0]?.opts.Cmd.slice(4)).toEqual(["", uuid(1)]);
    expect(engine.execs.some((e) => e.containerId === other)).toBe(false);

    const ended = h.auditRows().filter((r) => r.action === "exec.ended" && r.metadata.reason === "api_restart");
    expect(ended.map((r) => [r.metadata.session, r.metadata.cleaned])).toEqual([
      [uuid(1), true],
      [uuid(3), "container_gone"],
    ]);

    // Idempotent: nothing left to reap.
    expect(await reapOrphanedExecSessions({ db: h.db, environments: h.environments, clients: h.clients })).toEqual({ reaped: 0, pending: 0 });
  });

  it("adds a pass as the session's user when it wasn't root", async () => {
    const h = createHarness();
    const engine = new FakeEngine();
    const web = engine.add({ name: "web" }); // root default
    const app = engine.add({ name: "app", user: "app" }); // non-root default
    h.docker.set(SOCK, onlineDocker({}, engine));
    const env = h.environments.create({ name: "alpha", endpoint: SOCK });
    const start = (containerId: string, session: string, user: string) =>
      appendAuditRow(h.db, {
        action: "exec.started",
        userId: "user-1",
        targetType: "container",
        targetRef: containerId,
        envId: env.id,
        ip: null,
        metadata: { status: 200, session, shell: "sh", user, name: "x", image: "x:1" },
      });
    start(web, uuid(11), "nobody"); // override
    start(app, uuid(12), "(container default)"); // default is non-root
    start(app, uuid(13), "0"); // override to root

    expect(await reapOrphanedExecSessions({ db: h.db, environments: h.environments, clients: h.clients })).toEqual({ reaped: 3, pending: 0 });
    const passes = engine.cleanups().map((p) => [p.opts.Cmd[5], p.opts.User]);
    expect(passes).toEqual([
      [uuid(11), "0"],
      [uuid(11), "nobody"],
      [uuid(12), "0"],
      [uuid(12), undefined],
      [uuid(13), "0"],
    ]);
  });

  it("leaves sessions open when Docker is unreachable, and retries on the next start", async () => {
    const h = createHarness();
    h.docker.set(DOWN, failingDocker(errno("ECONNREFUSED")));
    const env = h.environments.create({ name: "down", endpoint: DOWN });
    started(h, env.id, "c1", uuid(9));

    expect(await reapOrphanedExecSessions({ db: h.db, environments: h.environments, clients: h.clients })).toEqual({ reaped: 0, pending: 1 });
    expect(h.auditRows().filter((r) => r.action === "exec.ended")).toEqual([]);

    const engine = new FakeEngine();
    engine.add({ id: "c1", name: "web" });
    h.docker.set(DOWN, onlineDocker({}, engine));
    h.clients.forget(env.id);
    expect(await reapOrphanedExecSessions({ db: h.db, environments: h.environments, clients: h.clients })).toEqual({ reaped: 1, pending: 0 });
  });
});
