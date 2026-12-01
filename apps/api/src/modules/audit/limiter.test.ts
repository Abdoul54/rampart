import { describe, expect, it } from "vitest";
import { limiterKey, UnauthenticatedAuditLimiter } from "./limiter.ts";

describe("limiterKey()", () => {
  it("keeps IPv4 addresses as-is", () => {
    expect(limiterKey("198.51.100.7")).toBe("198.51.100.7");
  });

  it("groups IPv6 addresses by /64", () => {
    const a = limiterKey("2001:db8:1:2:aaaa::1");
    expect(a).toBe("2001:0db8:0001:0002::/64");
    expect(limiterKey("2001:db8:1:2:ffff:ffff:ffff:ffff")).toBe(a);
    expect(limiterKey("2001:db8:1:3::1")).not.toBe(a);
    expect(limiterKey("::1")).toBe("0000:0000:0000:0000::/64");
  });

  it("buckets unknown sources together", () => {
    expect(limiterKey(null)).toBe("unknown");
  });
});

describe("UnauthenticatedAuditLimiter", () => {
  it("stops recording new sources when saturated, until windows expire", () => {
    let now = 0;
    const limiter = new UnauthenticatedAuditLimiter({ maxKeys: 2, now: () => now });
    expect(limiter.check("192.0.2.1").record).toBe(true);
    expect(limiter.check("192.0.2.2").record).toBe(true);
    expect(limiter.check("192.0.2.3").record).toBe(false);
    now += 60_000;
    expect(limiter.check("192.0.2.3").record).toBe(true);
  });
});
