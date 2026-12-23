import { PAGE_USER } from "@rampart/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, FakeEngine, onlineDocker } from "../test/harness.ts";

const SOCK = "/var/run/docker.sock";
const stops: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** Two people sharing a browser: the cookie is the admin's, the page was loaded for the operator. */
async function twoPeople() {
  const h = createHarness();
  const engine = new FakeEngine();
  const web = engine.add({ name: "web", image: "shop:1" });
  h.docker.set(SOCK, onlineDocker({}, engine));
  const env = h.environments.create({ name: "alpha", endpoint: SOCK });
  const admin = await h.createUser("admin@example.com", [{ role: "admin" }]);
  const olga = await h.createUser("olga@example.com", [{ role: "operator" }]);
  const cookie = (await h.login("admin@example.com")).cookie;
  const on = (page?: string) => (page ? { cookie, headers: { [PAGE_USER.header]: page } } : { cookie });
  return { h, web, env, admin, olga, cookie, on };
}

describe("a page left open while someone else signs in (same browser)", () => {
  it("can't change anything with the other person's session, and the attempt is audited as refused", async () => {
    const { h, web, env, olga, on } = await twoPeople();
    const path = `/api/environments/${env.id}/containers/${web}/restart`;
    const res = await h.request(h.app, path, { method: "POST", json: {}, ...on(olga.id) });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "session_changed" } });
    const rows = h.auditRows().filter((r) => JSON.stringify(r.metadata).includes("/restart"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).not.toBe("success");
  });

  it("can't read with it either, or sign the other person out", async () => {
    const { h, admin, olga, on } = await twoPeople();
    expect((await h.request(h.app, "/api/users", on(olga.id))).status).toBe(409);
    expect((await h.request(h.app, "/api/auth/sign-out", { method: "POST", json: {}, ...on(olga.id) })).status).toBe(409);
    expect((await h.request(h.app, "/api/users", on(admin.id))).status).toBe(200);
  });

  it("can't open a terminal, logs or a job's output with it", async () => {
    const { h, web, env, admin, olga, cookie } = await twoPeople();
    const server = await h.listen();
    stops.push(server.close);
    const open = async (kind: string, page: string) =>
      (await h.openSocket(`${server.ws}/ws/environments/${env.id}/containers/${web}/${kind}?${PAGE_USER.param}=${page}`, { cookie })).status;
    expect(await open("exec", olga.id)).toBe(409);
    expect(await open("logs", olga.id)).toBe(409);
    expect(await open("logs", admin.id)).toBe(101);
  });

  it("changes nothing for the page's own user, scripts that don't say, and pages without a session", async () => {
    const { h, admin, olga, on } = await twoPeople();
    expect((await h.request(h.app, "/api/me", on(admin.id))).status).toBe(200);
    expect((await h.request(h.app, "/api/me", on())).status).toBe(200);
    // Signed out: the usual answer, which sends the page to log in.
    expect((await h.request(h.app, "/api/me", { headers: { [PAGE_USER.header]: olga.id } })).status).toBe(401);
  });
});
