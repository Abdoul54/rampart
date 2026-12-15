import { afterEach, describe, expect, it, vi } from "vitest";
import { pacedClient, RequestPacer } from "./pacer.ts";

afterEach(() => {
  vi.useRealTimers();
});

const tick = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
};

describe("RequestPacer", () => {
  it("caps requests in flight and lets the waiting ones go in order", async () => {
    const pacer = new RequestPacer({ inFlight: 2, perSecond: 1000, burst: 100 });
    const started: number[] = [];
    const release: (() => void)[] = [];
    const runs = [0, 1, 2, 3].map((n) =>
      pacer.run(
        () =>
          new Promise<number>((resolve) => {
            started.push(n);
            release[n] = () => resolve(n);
          }),
      ),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual([0, 1]);
    expect(pacer.active).toBe(2);
    release[1]?.();
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2]));
    release[0]?.();
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3]));
    release[2]?.();
    release[3]?.();
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3]);
    expect(pacer.active).toBe(0);
  });

  it("spends the burst, then goes at the sustained rate", async () => {
    vi.useFakeTimers();
    const pacer = new RequestPacer({ inFlight: 100, perSecond: 10, burst: 3 }, () => Date.now());
    const started: number[] = [];
    const t0 = Date.now();
    const runs = Array.from({ length: 6 }, () => pacer.run(async () => started.push(Date.now() - t0)));
    await tick(0);
    expect(started).toEqual([0, 0, 0]);
    await tick(99);
    expect(started).toHaveLength(3);
    await tick(1);
    expect(started).toEqual([0, 0, 0, 100]);
    await tick(200);
    expect(started).toEqual([0, 0, 0, 100, 200, 300]);
    await Promise.all(runs);
  });

  it("frees the slot when a request fails", async () => {
    const pacer = new RequestPacer({ inFlight: 1, perSecond: 1000, burst: 10 });
    await expect(pacer.run(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await pacer.run(async () => "next")).toBe("next");
    expect(pacer.active).toBe(0);
  });
});

describe("pacedClient", () => {
  it("paces calls on the client and on the handles it returns, not the handles themselves", async () => {
    const pacer = new RequestPacer({ inFlight: 1, perSecond: 1000, burst: 10 });
    const run = vi.spyOn(pacer, "run");
    const client = {
      version: "1.47",
      listContainers: async () => [{ Id: "a" }],
      getContainer: (id: string) => ({ id, inspect: async () => ({ Id: id }) }),
    };
    const paced = pacedClient(client, pacer);
    expect(paced.version).toBe("1.47");
    expect(await paced.listContainers()).toEqual([{ Id: "a" }]);
    const handle = paced.getContainer("a");
    expect(run).toHaveBeenCalledTimes(1);
    expect(handle.id).toBe("a");
    expect(await handle.inspect()).toEqual({ Id: "a" });
    expect(run).toHaveBeenCalledTimes(2);
  });
});
