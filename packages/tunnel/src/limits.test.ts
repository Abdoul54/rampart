import { describe, expect, it } from "vitest";
import { backoffDelay, TokenBucket } from "./limits.ts";

describe("TokenBucket", () => {
  it("allows a burst, then the sustained rate", () => {
    let now = 0;
    const bucket = new TokenBucket({ ratePerSecond: 2, burst: 3, now: () => now });
    expect([bucket.take(), bucket.take(), bucket.take(), bucket.take()]).toEqual([true, true, true, false]);
    now += 500; // one token back
    expect([bucket.take(), bucket.take()]).toEqual([true, false]);
    now += 10_000; // refills to the burst, no further
    expect(Array.from({ length: 4 }, () => bucket.take())).toEqual([true, true, true, false]);
  });
});

describe("backoffDelay", () => {
  it("grows exponentially up to the cap, never below the base", () => {
    const top = (attempt: number) => backoffDelay(attempt, { random: () => 1 });
    expect([0, 1, 2, 3].map(top)).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(top(10)).toBe(60_000);
    expect(top(1_000)).toBe(60_000);
    expect(backoffDelay(5, { random: () => 0 })).toBe(1_000);
  });

  it("spreads agents out (full jitter)", () => {
    expect(backoffDelay(4, { random: () => 0.5 })).toBe(8_500);
  });
});
