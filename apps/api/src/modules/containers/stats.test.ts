import { describe, expect, it } from "vitest";
import { dockerHttpError, FakeEngine, onlineDocker } from "../../test/harness.ts";
import { cpuPercent, mapLimit, memoryUsage, StatsSampler } from "./stats.ts";

function engineWith(n: number) {
  const engine = new FakeEngine();
  for (let i = 0; i < n; i++) engine.add({ name: `c${String(i).padStart(2, "0")}` });
  engine.add({ name: "stopped", state: "exited" });
  return engine;
}

describe("StatsSampler", () => {
  it("shares one sample per environment within the window", async () => {
    const clock = { now: 0 };
    const engine = engineWith(3);
    const client = onlineDocker({}, engine);
    const sampler = new StatsSampler({ now: () => clock.now });

    // Concurrent and sequential requests inside 10 s: one round of Docker calls.
    const [a, b] = await Promise.all([sampler.sample("env", client), sampler.sample("env", client)]);
    clock.now += 9_999;
    const c = await sampler.sample("env", client);
    expect(engine.statsCalls).toBe(3); // running containers only
    expect(a).toBe(b);
    expect(c).toBe(a);

    clock.now += 1; // window over
    await sampler.sample("env", client);
    expect(engine.statsCalls).toBe(6);

    // Environments are independent.
    await sampler.sample("other-env", client);
    expect(engine.statsCalls).toBe(9);
  });

  it("computes CPU % from the previous one-shot sample (null the first time)", async () => {
    const clock = { now: 0 };
    const engine = engineWith(1);
    const sampler = new StatsSampler({ now: () => clock.now });
    const client = onlineDocker({}, engine);

    const first = await sampler.sample("env", client);
    const [id] = Object.keys(first.stats);
    expect(first.stats[id as string]).toEqual({ cpuPercent: null, memoryUsed: 200 * 1024 ** 2, memoryLimit: 2 * 1024 ** 3 });

    clock.now += 10_000;
    const second = await sampler.sample("env", client);
    expect(second.stats[id as string]?.cpuPercent).toBe(5);
  });

  it("caps concurrent Docker stats calls", async () => {
    const engine = engineWith(20);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    engine.statsGate = () => gate;
    const pending = new StatsSampler({ concurrency: 8 }).sample("env", onlineDocker({}, engine));
    await new Promise((r) => setTimeout(r, 10));
    expect(engine.statsInFlight).toBe(8);
    release();
    const sample = await pending;
    expect(engine.statsMaxInFlight).toBe(8);
    expect(Object.keys(sample.stats)).toHaveLength(20);
  });

  it("does not cache a failed sample", async () => {
    const engine = engineWith(1);
    let fail = true;
    const client = onlineDocker(
      {
        listContainers: async (o) => {
          if (fail) throw dockerHttpError(500, "boom");
          return engine.client().listContainers(o);
        },
      },
      engine,
    );
    const sampler = new StatsSampler({ now: () => 0 });
    await expect(sampler.sample("env", client)).rejects.toThrow(/boom/);
    fail = false;
    await expect(sampler.sample("env", client)).resolves.toMatchObject({ stats: expect.any(Object) });
  });

  it("skips containers that vanish mid-sample", async () => {
    const engine = engineWith(2);
    const base = engine.client();
    const client = onlineDocker(
      {
        getContainer: (id) => {
          const c = base.getContainer(id);
          return id.startsWith("c00".replace(/[^a-f0-9]/g, "a")) ? { ...c, stats: async () => Promise.reject(dockerHttpError(404, "gone")) } : c;
        },
      },
      engine,
    );
    const sample = await new StatsSampler().sample("env", client);
    expect(Object.keys(sample.stats)).toHaveLength(1);
  });
});

describe("stats helpers", () => {
  it("mapLimit preserves order and reports failures", async () => {
    const results = await mapLimit([1, 2, 3], 2, async (n) => {
      if (n === 2) throw new Error("x");
      return n * 10;
    });
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  });

  it("cpuPercent handles counter resets", () => {
    expect(cpuPercent({ total: 10, system: 100, cpus: 2 }, { total: 5, system: 200, cpus: 2 })).toBeNull();
    expect(cpuPercent({ total: 0, system: 0, cpus: 4 }, { total: 25, system: 100, cpus: 4 })).toBe(100);
  });

  it("memoryUsage excludes reclaimable cache (cgroup v1 and v2)", () => {
    expect(memoryUsage({ memory_stats: { usage: 100, limit: 1000, stats: { inactive_file: 30 } } })).toEqual({ memoryUsed: 70, memoryLimit: 1000 });
    expect(memoryUsage({ memory_stats: { usage: 100, limit: 1000, stats: { cache: 40 } } }).memoryUsed).toBe(60);
  });
});
