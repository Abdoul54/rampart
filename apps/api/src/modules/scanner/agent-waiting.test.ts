import { and, eq, schema } from "@rampart/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "../../test/docker-frames.ts";
import { createHarness, FakeEngine, onlineDocker } from "../../test/harness.ts";
import { ScannerService } from "./service.ts";
import { TrivyError } from "./trivy.ts";

vi.setConfig({ testTimeout: 15_000 });

const LOCAL = "unix:///var/run/a.sock";
const EDGE = "unix:///var/run/edge.sock";
const NEVER = { firstDelayMs: 1_000_000_000, syncMs: 1_000_000_000 };
const json = async (res: Response) => (await res.json()) as Record<string, any>;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

/** `alpha` is local; `edge` is an agent's host, connected or not as the test says. */
async function setup() {
  const h = createHarness({ scanConcurrency: 2 });
  cleanups.push(() => h.scanner.stop());
  const local = new FakeEngine();
  const remote = new FakeEngine();
  h.docker.set(LOCAL, onlineDocker({}, local));
  h.docker.set(EDGE, onlineDocker({}, remote));
  const alpha = h.environments.create({ name: "alpha", endpoint: LOCAL });
  const edge = h.environments.create({ name: "edge", endpoint: EDGE });
  h.db.update(schema.environments).set({ type: "agent" }).where(eq(schema.environments.id, edge.id)).run();
  await h.monitor.checkAll();
  const link: { now: object | null; revoked: boolean } = { now: {}, revoked: false };
  const wire = (scanner: ScannerService) => {
    scanner.agentLink = () => link.now;
    scanner.agentRevoked = () => link.revoked;
    return scanner;
  };
  wire(h.scanner);
  const connect = (scanner = h.scanner) => {
    link.now = {};
    scanner.agentChanged();
  };
  const cookies: Record<string, string> = {};
  for (const [who, role] of [["op", "operator"], ["viewer", "viewer"]] as const) {
    await h.createUser(`${who}@example.com`, [{ role }]);
    cookies[who] = (await h.login(`${who}@example.com`)).cookie;
  }
  await h.createUser("opalpha@example.com", [{ role: "operator", environmentId: alpha.id }]);
  cookies.opAlpha = (await h.login("opalpha@example.com")).cookie;
  const req = (who: string, envId: string, path: string, body?: unknown) =>
    h.request(h.app, `/api/environments/${envId}/vulnerabilities${path}`, { cookie: cookies[who] as string, ...(body === undefined ? {} : { method: "POST", json: body }) });
  const waiting = async (envId = edge.id) => (await json(await req("viewer", envId, "/waiting"))).scans as Record<string, any>[];
  const image = (engine: FakeEngine, tag: string) => {
    const id = engine.resources.addImage({ tags: [tag], size: 1_000 });
    engine.add({ name: tag.replace(/\W/g, "-"), imageId: id, image: tag });
    return id;
  };
  const rows = (imageId: string) => h.db.select().from(schema.scans).where(eq(schema.scans.imageId, imageId)).all();
  const idle = (scanner = h.scanner) => waitFor(() => scanner.queue.size.running === 0, 3000, "the running scans to finish");
  const done = (imageId: string) => waitFor(() => rows(imageId).at(-1)?.status === "done", 3000, "the scan to finish");
  const hold = () => {
    let open = () => {};
    h.trivy.gate = new Promise<void>((r) => (open = r));
    return () => {
      h.trivy.gate = null;
      open();
    };
  };
  /** Holds exports from the agent's host; the function returned lets them go on, or breaks them off. */
  const holdExport = () => {
    let open = () => {};
    remote.resources.exportCut = null;
    remote.resources.exportGate = new Promise<void>((r) => (open = r));
    return (cut: string | null = null) => {
      remote.resources.exportGate = null;
      remote.resources.exportCut = cut;
      open();
    };
  };
  const exporting = () => waitFor(() => remote.resources.exporting === 1, 3000, "the export to start");
  /** Rampart restarted: the same database, a new process. The agent has yet to reconnect. */
  const restart = async () => {
    await h.scanner.stop();
    link.now = null;
    const next = wire(new ScannerService(h.scannerDeps));
    cleanups.push(() => next.stop());
    await next.start(NEVER);
    return next;
  };
  return { h, local, remote, alpha, edge, link, connect, req, waiting, image, rows, idle, done, hold, holdExport, exporting, restart };
}

describe("an agent's scans wait for the agent", () => {
  it("queued while it's away, they wait, however long, and run when it connects; local scans go on", async () => {
    const t = await setup();
    const one = t.image(t.remote, "edge/one:1");
    const two = t.image(t.remote, "edge/two:1");
    const here = t.image(t.local, "local/app:1");
    t.link.now = null;
    for (const id of [one, two]) t.h.scanner.request(t.edge.id, id, "initial");
    t.h.scanner.request(t.alpha.id, here, "initial");
    await t.done(here);
    t.h.clock.now += 7 * 86_400_000;
    await t.idle();
    expect([one, two].map((id) => t.rows(id)[0]?.status)).toEqual(["queued", "queued"]);
    expect(await t.waiting()).toEqual([one, two].map((imageId) => expect.objectContaining({ imageId, status: "queued", waitingForAgent: true })));

    t.connect();
    await t.done(one);
    await t.done(two);
    expect(await t.waiting()).toEqual([]);
  });

  it("are listed by the name the container calls the image", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    const byId = t.remote.resources.addImage({ tags: [], digests: [], size: 1_000 });
    t.remote.add({ name: "by-id", imageId: byId, image: byId });
    t.link.now = null;
    await t.h.scanner.queueInitial(t.edge.id);
    expect((await t.waiting()).map((s) => [s.imageId, s.imageRef])).toEqual([[id, "edge/one:1"], [byId, null]]);
  });

  it("asked for by hand, they are listed by the image's name too; while the agent is away, by the one it had last", async () => {
    const t = await setup();
    const asked = t.remote.resources.addImage({ tags: ["acme/edge:1"], size: 1_000 });
    const release = t.hold();
    expect((await t.req("op", t.edge.id, `/images/${asked}/scan`, {})).status).toBe(202);
    expect(t.rows(asked).at(-1)?.imageRef).toBe("acme/edge:1");
    release();
    await t.done(asked);

    // The host can't be asked now.
    t.link.now = null;
    t.h.docker.hosts.delete(EDGE);
    expect((await t.req("op", t.edge.id, `/images/${asked}/scan`, {})).status).toBe(202);
    expect(await t.waiting()).toMatchObject([{ imageId: asked, imageRef: "acme/edge:1" }]);
  });

  it("survive a Rampart restart, still waiting, and run once the agent is back", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    t.link.now = null;
    const { scan } = t.h.scanner.request(t.edge.id, id, "manual", { force: true });
    const next = await t.restart();
    await t.idle(next);
    expect(t.rows(id)).toEqual([expect.objectContaining({ id: scan.id, status: "queued", trigger: "manual", error: null })]);
    expect(next.queue.waitingKeys()).toEqual([id]);
    // And another one.
    await next.stop();
    const again = await t.restart();
    expect(again.queue.waitingKeys()).toEqual([id]);
    t.connect(again);
    await t.done(id);
    expect(t.rows(id)).toHaveLength(1);
  });

  it("one that is running when Rampart stops goes back to the queue, though the tunnels close too, and that isn't a lost connection", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    const release = t.holdExport();
    t.h.scanner.request(t.edge.id, id, "manual", { force: true });
    await t.exporting();
    const stopped = t.h.scanner.stop();
    t.link.now = null;
    release("aborted");
    await stopped;
    expect(t.rows(id)[0]).toMatchObject({ status: "queued", startedAt: null, lostConnections: 0 });
  });

  it("a connection lost while the image is read puts it back, three times; the fourth fails it and says why", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    let release = t.holdExport();
    const changed: string[][] = [];
    t.h.scanner.onFindingsChanged = (envs) => void changed.push(envs);
    t.h.scanner.request(t.edge.id, id, "manual", { force: true });
    for (let lost = 1; lost <= 4; lost++) {
      await t.exporting();
      t.link.now = null;
      release("aborted");
      await t.idle();
      if (lost === 4) break;
      expect(t.rows(id)[0]).toMatchObject({ status: "queued", startedAt: null, lostConnections: lost, error: null });
      expect(changed).toEqual([]);
      release = t.holdExport();
      t.connect();
    }
    expect(t.rows(id)).toEqual([expect.objectContaining({ status: "failed", error: expect.stringMatching(/lost its connection.*4 times/) })]);
    expect(await t.waiting()).toEqual([]);
    expect(t.h.trivy.calls).toEqual([]);
  });

  it("the tunnel's end may be noticed just after the export broke, or the agent be back already: a lost connection too", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    const release = t.holdExport();
    t.h.scanner.request(t.edge.id, id, "manual", { force: true });
    await t.exporting();
    release("aborted");
    setTimeout(() => {
      t.remote.resources.exportCut = null;
      t.link.now = {};
    }, 150);
    await t.done(id);
    expect(t.rows(id)).toEqual([expect.objectContaining({ status: "done", lostConnections: 1 })]);
  });

  it("the connection doesn't matter once the image is here", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    const release = t.hold();
    t.h.scanner.request(t.edge.id, id, "manual", { force: true });
    await waitFor(() => t.h.trivy.running === 1);
    t.link.now = null;
    release();
    await t.done(id);
    expect(t.rows(id)[0]).toMatchObject({ lostConnections: 0 });
  });

  it("an export that breaks off with the agent still connected fails", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    const release = t.holdExport();
    t.h.scanner.request(t.edge.id, id, "manual", { force: true });
    await t.exporting();
    release("disk error");
    await t.idle();
    expect(t.rows(id)[0]).toMatchObject({ status: "failed", error: expect.stringContaining("disk error"), lostConnections: 0 });
  });

  it("a scan Trivy can't do still fails at once", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    t.h.trivy.failures.push(new TrivyError("failed", "boom"));
    t.h.scanner.request(t.edge.id, id, "manual", { force: true });
    await t.idle();
    expect(t.rows(id)[0]).toMatchObject({ status: "failed", error: "boom" });
  });
});

describe("the same image on another host", () => {
  it("a connected host asking for it takes over a scan that waits for an agent", async () => {
    const t = await setup();
    const id = t.image(t.remote, "shared/app:1");
    t.local.resources.addImage({ id, tags: ["shared/app:1"], size: 1_000 });
    t.link.now = null;
    t.h.scanner.request(t.edge.id, id, "initial");
    expect(t.h.scanner.request(t.alpha.id, id, "manual").outcome).toBe("queued");
    await t.done(id);
    expect(t.rows(id)).toEqual([expect.objectContaining({ environmentId: t.alpha.id, trigger: "manual" })]);
    expect(await t.waiting()).toEqual([]);
  });

  it("so does one that already has it, without being asked", async () => {
    const t = await setup();
    const id = t.image(t.remote, "shared/app:1");
    t.link.now = null;
    t.h.scanner.request(t.edge.id, id, "initial");
    await t.h.scanner.syncEnvironments();
    expect(t.rows(id)[0]).toMatchObject({ status: "queued", environmentId: t.edge.id });
    t.local.resources.addImage({ id, tags: ["shared/app:1"], size: 1_000 });
    await t.h.scanner.syncEnvironments();
    await t.done(id);
    expect(t.rows(id)[0]).toMatchObject({ environmentId: t.alpha.id });
  });
});

describe("dropping scans that wait", () => {
  it("revoking the agent drops them, for good; enrolling again scans the images it uses", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    const here = t.image(t.local, "local/app:1");
    t.link.now = null;
    t.h.scanner.request(t.edge.id, id, "initial");
    t.link.revoked = true;
    expect(t.h.scanner.dropEnvironment(t.edge.id)).toBe(1);
    expect(t.rows(id)).toEqual([]);
    expect(t.h.scanner.queue.has(id)).toBe(false);
    // No agent will ever come for these.
    expect(() => t.h.scanner.request(t.edge.id, id, "manual")).toThrow(/revoked/);
    t.link.revoked = false;
    t.connect();
    await t.h.scanner.syncEnvironments();
    await t.done(id);
    await t.done(here);
  });

  it("a scan running when the agent is revoked isn't queued again", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    const release = t.holdExport();
    t.h.scanner.request(t.edge.id, id, "manual", { force: true });
    await t.exporting();
    t.link.revoked = true;
    t.h.scanner.dropEnvironment(t.edge.id);
    release("aborted");
    await t.idle();
    expect(t.h.scanner.queue.has(id)).toBe(false);
    expect(t.rows(id)).toEqual([expect.objectContaining({ status: "failed", error: expect.stringMatching(/revoked/) })]);
  });

  it("agents revoked while Rampart was down (rotating its identity): dropped at the next start", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    t.link.now = null;
    t.h.scanner.request(t.edge.id, id, "manual", { force: true });
    t.link.revoked = true;
    const next = await t.restart();
    expect(next.queue.has(id)).toBe(false);
    expect(t.rows(id)).toEqual([]);
  });

  it("deleting the environment drops them, and the image can be scanned elsewhere afterwards", async () => {
    const t = await setup();
    const id = t.image(t.remote, "shared/app:1");
    t.link.now = null;
    t.h.scanner.request(t.edge.id, id, "manual", { force: true });
    t.h.environments.remove(t.edge.id, "edge");
    expect(t.rows(id)).toEqual([]);
    expect(t.h.scanner.queue.has(id)).toBe(false);
    t.local.resources.addImage({ id, tags: ["shared/app:1"], size: 1_000 });
    t.h.scanner.request(t.alpha.id, id, "manual", { force: true });
    await t.done(id);
  });
});

describe("cancelling scans that wait", () => {
  const cancel = (t: Awaited<ReturnType<typeof setup>>, who: string, imageIds: string[], envId = t.edge.id) => t.req(who, envId, "/waiting/cancel", { imageIds });

  it("an operator can, one or several; each is audited; they stay cancelled when the agent is back", async () => {
    const t = await setup();
    const [one, two, three] = ["edge/one:1", "edge/two:1", "edge/three:1"].map((tag) => t.image(t.remote, tag)) as [string, string, string];
    t.link.now = null;
    for (const id of [one, two, three]) t.h.scanner.request(t.edge.id, id, "initial");
    const r = await cancel(t, "op", [one, two]);
    expect(r.status).toBe(200);
    expect((await json(r)).result.counts).toEqual({ done: 2, skipped: 0, failed: 0 });
    expect((await t.waiting()).map((s) => s.imageId)).toEqual([three]);
    expect(t.rows(one)[0]).toMatchObject({ status: "cancelled", error: null });

    const items = t.h.auditRows().filter((x) => x.action === "scans.cancel");
    expect(items.map((x) => [x.targetType, x.targetRef, x.envId])).toEqual([["image", one, t.edge.id], ["image", two, t.edge.id]]);
    expect(items[0]?.metadata).toMatchObject({ scanId: expect.any(String), trigger: "initial", bulk: expect.any(String), outcome: "success" });
    expect(t.h.auditRows().find((x) => x.action === "scans.bulk_cancel")?.metadata).toMatchObject({ total: 2, done: 2 });

    t.connect();
    await t.h.scanner.syncEnvironments();
    await t.done(three);
    await t.idle();
    expect([one, two].map((id) => t.rows(id).map((x) => x.status))).toEqual([["cancelled"], ["cancelled"]]);
    // Nor does a restart bring them back.
    const next = await t.restart();
    t.connect(next);
    await next.syncEnvironments();
    await t.idle(next);
    expect(t.rows(one).map((x) => x.status)).toEqual(["cancelled"]);
    // The image reads as before the scan was queued, and can be scanned on request.
    const list = (await json(await t.req("viewer", t.edge.id, ""))).images as Record<string, any>[];
    expect(list.find((i) => i.id === one)).toMatchObject({ status: "not_scanned" });
    next.request(t.edge.id, one, "manual", { force: true });
    await t.done(one);
  });

  it("needs scans:run there, and only takes this environment's own waiting scans", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    t.link.now = null;
    t.h.scanner.request(t.edge.id, id, "manual", { force: true });
    expect((await cancel(t, "viewer", [id])).status).toBe(403);
    expect((await cancel(t, "opAlpha", [id])).status).toBe(403);
    expect((await t.req("opAlpha", t.edge.id, "/waiting")).status).toBe(403);
    expect((await cancel(t, "op", [])).status).toBe(400);
    // Asked for on another environment, it's left alone.
    const other = await json(await cancel(t, "opAlpha", [id], t.alpha.id));
    expect(other.result.results).toEqual([expect.objectContaining({ status: "skipped", reason: "Not waiting any more" })]);
    expect(t.rows(id)[0]?.status).toBe("queued");
  });

  it("one that already runs isn't cancelled", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    const release = t.hold();
    t.h.scanner.request(t.edge.id, id, "manual", { force: true });
    await waitFor(() => t.h.trivy.running === 1);
    const r = await json(await cancel(t, "op", [id]));
    expect(r.result.results[0]).toMatchObject({ status: "skipped", reason: "Already running" });
    release();
    await t.done(id);
  });

  it("the scanner's queue names the agent they wait for", async () => {
    const t = await setup();
    const id = t.image(t.remote, "edge/one:1");
    t.link.now = null;
    t.h.scanner.request(t.edge.id, id, "manual", { force: true });
    expect((await t.h.scanner.status()).queue.queued).toEqual([expect.objectContaining({ imageId: id, waitingFor: "edge" })]);
    expect(t.h.db.select().from(schema.scans).where(and(eq(schema.scans.imageId, id), eq(schema.scans.status, "queued"))).all()).toHaveLength(1);
  });
});
