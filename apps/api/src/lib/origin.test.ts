import { describe, expect, it } from "vitest";
import { isAllowedOrigin, requestOrigin } from "./origin.ts";

const req = (url: string, headers: Record<string, string> = {}) => ({ url, headers: new Headers(headers) });

describe("requestOrigin", () => {
  it("is the scheme the request came in on and the Host it was sent to", () => {
    expect(requestOrigin(req("https://10.0.0.5:9443/api/x", { host: "10.0.0.5:9443" }), false)).toBe("https://10.0.0.5:9443");
    expect(requestOrigin(req("http://localhost/api/x", { host: "nas.local:8080" }), false)).toBe("http://nas.local:8080");
    expect(requestOrigin(req("https://x/", { host: "[::1]:9443" }), false)).toBe("https://[::1]:9443");
    expect(requestOrigin(req("https://x/", { host: "evil.example/path" }), false)).toBeNull();
  });

  it("reads the proxy's headers (right-most value) only with TRUST_PROXY", () => {
    const behind = req("http://rampart:3000/api/x", { host: "rampart:3000", "x-forwarded-proto": "http, https", "x-forwarded-host": "a.example, rampart.example.com" });
    expect(requestOrigin(behind, false)).toBe("http://rampart:3000");
    expect(requestOrigin(behind, true)).toBe("https://rampart.example.com");
    expect(requestOrigin(req("http://r/", { host: "r", "x-forwarded-proto": "gopher", "x-forwarded-host": "bad host" }), true)).toBe("http://r");
  });
});

describe("isAllowedOrigin", () => {
  const sameOrigin = { origins: [], sameOrigin: true, trustProxy: false };
  const pinned = { origins: ["https://rampart.example.com"], sameOrigin: false, trustProxy: false };
  const at = req("https://192.168.1.20:9443/ws/x", { host: "192.168.1.20:9443" });

  it("same-origin mode: the request's own origin only", () => {
    expect(isAllowedOrigin("https://192.168.1.20:9443", at, sameOrigin)).toBe(true);
    expect(isAllowedOrigin("http://192.168.1.20:9443", at, sameOrigin)).toBe(false);
    expect(isAllowedOrigin("https://192.168.1.20:9444", at, sameOrigin)).toBe(false);
    expect(isAllowedOrigin("https://evil.example", at, sameOrigin)).toBe(false);
    expect(isAllowedOrigin("null", at, sameOrigin)).toBe(false);
    expect(isAllowedOrigin(undefined, at, sameOrigin)).toBe(false);
  });

  it("pinned mode: only the configured origins, wherever the request went", () => {
    expect(isAllowedOrigin("https://192.168.1.20:9443", at, pinned)).toBe(false);
    expect(isAllowedOrigin("https://rampart.example.com", at, pinned)).toBe(true);
    expect(isAllowedOrigin("https://rampart.example.com/path", at, pinned)).toBe(true);
  });
});
