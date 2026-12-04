import { describe, expect, it } from "vitest";
import { loadConfig } from "./env.ts";

const prod = (extra: Record<string, string> = {}) => loadConfig({ NODE_ENV: "production", RAMPART_DATA_DIR: "/data", ...extra });

describe("listeners", () => {
  it("production: HTTPS on 9443 for everyone, plain HTTP on loopback for Next and the healthcheck", () => {
    const c = prod();
    expect(c.listeners).toEqual([
      { name: "internal", host: "127.0.0.1", port: 3000, tls: false },
      { name: "https", host: "0.0.0.0", port: 9443, tls: true },
    ]);
    expect(c.auth).toMatchObject({ pinned: false, sameOrigin: true, secureCookies: true, baseUrl: "https://localhost:9443" });
    expect(c.tls).toEqual({ certsDir: "/data/certs", certFile: null, keyFile: null });
  });

  it("RAMPART_HTTP_PORT adds public plain HTTP (behind a TLS proxy); on PORT it reuses the internal listener", () => {
    expect(prod({ RAMPART_HTTP_PORT: "8080" }).listeners.map((l) => `${l.name} ${l.host}:${l.port}`)).toEqual([
      "internal 127.0.0.1:3000",
      "https 0.0.0.0:9443",
      "http 0.0.0.0:8080",
    ]);
    expect(prod({ RAMPART_HTTP_PORT: "3000", RAMPART_HTTPS_PORT: "0" }).listeners.map((l) => `${l.name} ${l.host}:${l.port}`)).toEqual(["internal 0.0.0.0:3000"]);
  });

  it("refuses a configuration that can't be reached or that collides", () => {
    expect(() => prod({ RAMPART_HTTPS_PORT: "0" })).toThrow(/unreachable/);
    expect(() => prod({ RAMPART_HTTPS_PORT: "3000" })).toThrow(/must differ/);
    expect(() => prod({ RAMPART_HTTPS_PORT: "8080", RAMPART_HTTP_PORT: "8080" })).toThrow(/must differ/);
  });

  it("BETTER_AUTH_URL pins the origin; plain http turns Secure cookies off", () => {
    expect(prod({ BETTER_AUTH_URL: "https://rampart.example.com" }).auth).toMatchObject({ pinned: true, sameOrigin: false, secureCookies: true, baseUrl: "https://rampart.example.com" });
    expect(prod({ BETTER_AUTH_URL: "http://10.0.0.5:3000" }).auth.secureCookies).toBe(false);
  });

  it("development: one plain-HTTP listener on loopback, as before", () => {
    const c = loadConfig({ NODE_ENV: "development" });
    expect(c.listeners).toEqual([{ name: "internal", host: "127.0.0.1", port: 3000, tls: false }]);
    expect(c.auth).toMatchObject({ baseUrl: "http://localhost:3000", secureCookies: false });
  });
});
