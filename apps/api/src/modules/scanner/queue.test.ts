import { describe, expect, it } from "vitest";
import { waitFor } from "../../test/docker-frames.ts";
import { PRIORITY, ScanQueue } from "./queue.ts";

function gated() {
  const order: string[] = [];
  const gates = new Map<string, () => void>();
  const aborted: string[] = [];
  const task = (key: string) => (signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      order.push(key);
      gates.set(key, resolve);
      const onAbort = () => {
        aborted.push(key);
        resolve();
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort);
    });
  const release = async (key: string) => {
    await waitFor(() => gates.has(key), 1000, `${key} to start`);
    gates.get(key)?.();
    gates.delete(key);
  };
  return { order, task, release, aborted, started: () => [...gates.keys()] };
}

describe("ScanQueue", () => {
  it("dedupes by key: a waiting or running key isn't queued twice", async () => {
    const q = new ScanQueue({ concurrency: 1 });
    const g = gated();
    expect(q.add({ key: "a", priority: PRIORITY.normal, run: g.task("a") })).toBe("queued");
    expect(q.add({ key: "a", priority: PRIORITY.normal, run: g.task("a") })).toBe("running");
    expect(q.add({ key: "b", priority: PRIORITY.normal, run: g.task("b") })).toBe("queued");
    expect(q.add({ key: "b", priority: PRIORITY.low, run: g.task("b") })).toBe("waiting");
    expect(q.size).toEqual({ waiting: 1, running: 1 });
    await g.release("a");
    await g.release("b");
    await waitFor(() => q.size.running === 0);
    expect(g.order).toEqual(["a", "b"]);
  });

  it("runs at most `concurrency` at once, high priority first, FIFO within a priority", async () => {
    const q = new ScanQueue({ concurrency: 2 });
    const g = gated();
    for (const k of ["n1", "n2", "n3"]) q.add({ key: k, priority: PRIORITY.normal, run: g.task(k) });
    q.add({ key: "h1", priority: PRIORITY.high, run: g.task("h1") });
    expect(q.runningKeys()).toEqual(["n1", "n2"]);
    expect(q.waitingKeys()).toEqual(["h1", "n3"]);
    await g.release("n1");
    await waitFor(() => q.isRunning("h1"));
    expect(q.runningKeys().length).toBe(2);
    await g.release("n2");
    await g.release("h1");
    await g.release("n3");
    expect(g.order).toEqual(["n1", "n2", "h1", "n3"]);
  });

  it("raising a waiting key's priority moves it forward", async () => {
    const q = new ScanQueue({ concurrency: 1 });
    const g = gated();
    q.add({ key: "x", priority: PRIORITY.normal, run: g.task("x") });
    q.add({ key: "slow", priority: PRIORITY.low, run: g.task("slow") });
    q.add({ key: "y", priority: PRIORITY.normal, run: g.task("y") });
    expect(q.add({ key: "slow", priority: PRIORITY.high, run: g.task("slow") })).toBe("raised");
    expect(q.waitingKeys()).toEqual(["slow", "y"]);
    for (const k of ["x", "slow", "y"]) await g.release(k);
    expect(g.order).toEqual(["x", "slow", "y"]);
  });

  it("the low (initial-scan) lane never takes more than one slot", async () => {
    const q = new ScanQueue({ concurrency: 2, lowConcurrency: 1 });
    const g = gated();
    for (const k of ["i1", "i2", "i3"]) q.add({ key: k, priority: PRIORITY.low, run: g.task(k) });
    expect(q.runningKeys()).toEqual(["i1"]);
    // The second slot is free for a manual scan.
    q.add({ key: "manual", priority: PRIORITY.high, run: g.task("manual") });
    expect(q.runningKeys().sort()).toEqual(["i1", "manual"]);
    await g.release("manual");
    await waitFor(() => !q.isRunning("manual"));
    expect(q.runningKeys()).toEqual(["i1"]);
    await g.release("i1");
    await waitFor(() => q.isRunning("i2"));
    expect(q.runningKeys()).toEqual(["i2"]);
  });

  it("runs one task of a group at a time (an agent's exports), and lets other work past it", async () => {
    const q = new ScanQueue({ concurrency: 3 });
    const g = gated();
    q.add({ key: "a1", priority: PRIORITY.high, group: "agent:a", run: g.task("a1") });
    q.add({ key: "a2", priority: PRIORITY.high, group: "agent:a", run: g.task("a2") });
    q.add({ key: "b1", priority: PRIORITY.normal, group: "agent:b", run: g.task("b1") });
    q.add({ key: "local", priority: PRIORITY.normal, run: g.task("local") });
    // a2 waits for a1 although a slot is free; b1 and local don't wait.
    expect(q.runningKeys().sort()).toEqual(["a1", "b1", "local"]);
    expect(q.waitingKeys()).toEqual(["a2"]);
    await g.release("b1");
    await waitFor(() => !q.isRunning("b1"));
    expect(q.isRunning("a2")).toBe(false);
    await g.release("a1");
    await waitFor(() => q.isRunning("a2"));
    await g.release("a2");
    await g.release("local");
    expect(g.order).toEqual(["a1", "b1", "local", "a2"]);
  });

  it("a failing task doesn't stop the queue", async () => {
    const q = new ScanQueue({ concurrency: 1 });
    const ran: string[] = [];
    q.add({ key: "bad", priority: PRIORITY.normal, run: async () => {
      ran.push("bad");
      throw new Error("boom");
    } });
    q.add({ key: "good", priority: PRIORITY.normal, run: async () => void ran.push("good") });
    await waitFor(() => ran.length === 2);
    expect(ran).toEqual(["bad", "good"]);
  });

  it("stop() aborts running tasks, drops waiting ones and refuses new work", async () => {
    const q = new ScanQueue({ concurrency: 1 });
    const g = gated();
    q.add({ key: "a", priority: PRIORITY.normal, run: g.task("a") });
    q.add({ key: "b", priority: PRIORITY.normal, run: g.task("b") });
    expect(await q.stop()).toEqual(["b"]);
    expect(g.aborted).toEqual(["a"]);
    expect(q.add({ key: "c", priority: PRIORITY.high, run: g.task("c") })).toBe("waiting");
    expect(q.size).toEqual({ waiting: 0, running: 0 });
  });

  it("a task that isn't ready waits without holding a slot or its lane, and runs once it is", async () => {
    const q = new ScanQueue({ concurrency: 1 });
    const t = gated();
    let connected = false;
    q.add({ key: "remote", priority: PRIORITY.high, group: "agent:e", ready: () => connected, run: t.task("remote") });
    q.add({ key: "local", priority: PRIORITY.low, run: t.task("local") });
    await waitFor(() => t.order.length === 1);
    expect(t.order).toEqual(["local"]);
    expect(q.waitingKeys()).toEqual(["remote"]);
    await t.release("local");
    await waitFor(() => q.size.running === 0);
    expect(t.order).toEqual(["local"]);

    connected = true;
    q.poke();
    await t.release("remote");
    await waitFor(() => q.size.running === 0 && q.size.waiting === 0);
  });

  it("a task can go back to the queue: it keeps its place and waits until it's ready again", async () => {
    const q = new ScanQueue({ concurrency: 1 });
    const order: string[] = [];
    let connected = true;
    q.add({
      key: "first",
      priority: PRIORITY.normal,
      ready: () => connected,
      run: async () => {
        order.push("first");
        if (order.length > 1) return;
        connected = false;
        return "again";
      },
    });
    q.add({ key: "second", priority: PRIORITY.normal, run: async () => void order.push("second") });
    await waitFor(() => order.length === 2 && q.size.running === 0);
    expect(order).toEqual(["first", "second"]);
    expect(q.waitingKeys()).toEqual(["first"]);
    connected = true;
    q.poke();
    await waitFor(() => q.size.waiting === 0 && q.size.running === 0);
    expect(order).toEqual(["first", "second", "first"]);
  });

  it("drops the waiting tasks of an owner, never a running one", async () => {
    const q = new ScanQueue({ concurrency: 1 });
    const t = gated();
    q.add({ key: "a1", priority: PRIORITY.normal, owner: "a", run: t.task("a1") });
    for (const [key, owner] of [["a2", "a"], ["b1", "b"], ["a3", "a"]] as const) q.add({ key, priority: PRIORITY.normal, owner, run: t.task(key) });
    expect(q.dropOwner("a")).toEqual(["a2", "a3"]);
    expect(q.waitingKeys()).toEqual(["b1"]);
    expect(q.runningKeys()).toEqual(["a1"]);
    await t.release("a1");
    await t.release("b1");
  });
});
