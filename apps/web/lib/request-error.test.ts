import { describe, expect, it } from "vitest";
import { requestErrorEntry } from "./request-error";

const ID = "3b1f0c1e-5a64-4c1e-9a53-0d3f6f3f2b11";
const context = { routePath: "/(dashboard)/env/[envId]/stacks/[stackId]" };

describe("the UI server's log entry for a failed page", () => {
  it("has the route's pattern, the request id Rampart's API gave it, and the stack", () => {
    const entry = requestErrorEntry(
      new Error("no stack called hunter2"),
      { path: "/env/abc/stacks/hunter2?q=hunter2", method: "GET", headers: { "x-request-id": ID, cookie: "session=hunter2" } },
      context,
    );
    expect(entry.split("\n")[0]).toBe(`[web] 500 GET /(dashboard)/env/[envId]/stacks/[stackId] (request ${ID})`);
    expect(entry).toMatch(/Error: message withheld\n\s+at .*request-error\.test\.ts:\d+:\d+/);
    expect(entry).not.toContain("hunter2");
  });

  it("takes no request id that isn't one of ours", () => {
    for (const sent of [undefined, "", "x\n[api] 500 forged", [ID, ID], `${ID} extra`]) {
      const entry = requestErrorEntry(new Error("x"), { path: "/", method: "GET", headers: { "x-request-id": sent } }, context);
      expect(entry.split("\n")[0]).toBe("[web] 500 GET /(dashboard)/env/[envId]/stacks/[stackId] (request unknown)");
      expect(entry).not.toContain("forged");
    }
  });
});
