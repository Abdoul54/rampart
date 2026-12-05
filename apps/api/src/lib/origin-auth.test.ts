import { describe, expect, it } from "vitest";
import { createHarness, PASSWORD } from "../test/harness.ts";

/** The 0.2 default: no BETTER_AUTH_URL, HTTPS, Rampart reached on whatever address. */
describe("sign-in without a configured URL (same-origin)", () => {
  const signIn = async (url: string, origin: string) => {
    const h = createHarness({ sameOrigin: true, secureCookies: true });
    await h.createUser("admin@example.com");
    return h.request(h.app, url, { json: { email: "admin@example.com", password: PASSWORD }, headers: { origin } });
  };

  it("works on any address the browser used, with Secure __Secure- cookies", async () => {
    for (const at of ["https://192.168.1.20:9443", "https://nas.local:8443", "https://localhost:9443"]) {
      const res = await signIn(`${at}/api/auth/sign-in/email`, at);
      expect(res.status, at).toBe(200);
      const cookie = res.headers.getSetCookie().find((c) => c.includes("session_token"));
      expect(cookie, at).toMatch(/^__Secure-rampart\.session_token=/);
      expect(cookie, at).toMatch(/; Secure/);
    }
  });

  it("refuses a cross-site origin, or the right host on the wrong scheme", async () => {
    expect((await signIn("https://192.168.1.20:9443/api/auth/sign-in/email", "https://evil.example")).status).toBe(403);
    expect((await signIn("https://192.168.1.20:9443/api/auth/sign-in/email", "http://192.168.1.20:9443")).status).toBe(403);
  });
});

describe("sign-in with BETTER_AUTH_URL set (pinned)", () => {
  it("accepts only that origin", async () => {
    const h = createHarness();
    await h.createUser("admin@example.com");
    const at = (origin: string) => h.request(h.app, "/api/auth/sign-in/email", { json: { email: "admin@example.com", password: PASSWORD }, headers: { origin } });
    expect((await at("http://localhost:3000")).status).toBe(200);
    expect((await at("http://localhost")).status).toBe(403);
    expect((await at("https://evil.example")).status).toBe(403);
  });
});
