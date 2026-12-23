import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { format } from "node:util";
import { DrizzleQueryError, sql } from "drizzle-orm";
import type { Context } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, errno, failingDocker, ORIGIN, onlineDocker } from "../test/harness.ts";
import type { AppEnv } from "./context.ts";
import { AppError, errors } from "./errors.ts";
import { proxyToNext } from "./next-proxy.ts";

const SOCK = "unix:///var/run/a.sock";
const SECRET = "hunter2-Sup3rS3cret";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const closers: (() => void)[] = [];
let printed: string[] = [];
beforeEach(() => {
  printed = [];
  // What the terminal (docker logs) would show, whatever the arguments are.
  for (const level of ["error", "warn", "log", "info"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void printed.push(format(...args)));
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0)) close();
});
const logged = () => printed.filter((l) => l.startsWith("[api] 500"));

/** The production middleware with one route that does what the test says. */
function appWith(handler: (c: Context<AppEnv>) => Response | Promise<Response>) {
  const app = createHarness().appWith((custom) => custom.post("/api/tests/:testId/run", handler));
  return () => app.request(`/api/tests/${SECRET}/run`, { method: "POST", headers: { origin: ORIGIN } });
}

describe("500s in the log", () => {
  it("a route that throws: one entry with the route, the request id and the stack, and nothing from the request", async () => {
    const h = createHarness();
    const a = h.environments.create({ name: "alpha", endpoint: SOCK });
    h.docker.set(SOCK, onlineDocker());
    await h.createUser("admin@example.com", [{ role: "admin" }]);
    const { cookie } = await h.login("admin@example.com");
    vi.spyOn(h.stacks, "create").mockImplementation(async function brokenCreate() {
      return (undefined as unknown as { rows: { id: string } }).rows as never;
    });
    const res = await h.app.request(`/api/environments/${a.id}/stacks?note=${SECRET}`, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json", "x-request-id": "sent-by-the-client" },
      body: JSON.stringify({ name: "shop", composeYaml: "services:\n  web:\n    image: nginx:1.27\n", env: `DB_PASSWORD=${SECRET}\n` }),
    });

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { code: "internal", message: "Internal server error" } });
    const id = res.headers.get("x-request-id") ?? "";
    expect(id).toMatch(UUID);
    expect(logged()).toHaveLength(1);
    const [entry = ""] = logged();
    expect(entry.split("\n")[0]).toBe(`[api] 500 POST /api/environments/:envId/stacks (request ${id})`);
    expect(entry).toContain("TypeError: Cannot read properties of undefined (reading 'rows')");
    expect(entry).toMatch(/\n\s+at .*brokenCreate .*server-errors\.test\.ts:\d+:\d+/);
    const all = printed.join("\n");
    for (const kept of [SECRET, "DB_PASSWORD", "nginx", cookie, a.id, "sent-by-the-client"]) expect(all).not.toContain(kept);
  });

  it("a database error: SQLite's reason and where, never the values", async () => {
    const h = createHarness();
    const a = h.environments.create({ name: "alpha", endpoint: SOCK });
    h.docker.set(SOCK, onlineDocker());
    await h.createUser("admin@example.com", [{ role: "admin" }]);
    const { cookie } = await h.login("admin@example.com");
    h.db.run(sql`create trigger full before insert on stacks begin select raise(abort, 'disk I/O error'); end`);
    const res = await h.app.request(`/api/environments/${a.id}/stacks`, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ name: "shop", composeYaml: "services:\n  web:\n    image: nginx:1.27\n", env: `DB_PASSWORD=${SECRET}\n` }),
    });
    expect(res.status).toBe(500);
    const [entry = ""] = logged();
    expect(entry).toMatch(/SqliteError \[SQLITE_\w+\]: disk I\/O error/);
    expect(entry).toMatch(/at .*StackService\.create/);
    const all = printed.join("\n");
    for (const kept of [SECRET, "DB_PASSWORD", "nginx"]) expect(all).not.toContain(kept);
  });

  it("messages that quote what they were given are withheld, the stack still says where", async () => {
    const throwers: Record<string, () => unknown> = {
      json: () => JSON.parse(`${SECRET} is not json`),
      url: () => new URL(`http//${SECRET}`),
      own: () => {
        throw new Error(`can't use ${SECRET}\n    at ${SECRET} (/app/x.js:1:1)`);
      },
      caused: () => {
        throw new Error("outer", { cause: Object.assign(new Error(`token ${SECRET}`), { code: "EAUTH", config: { password: SECRET } }) });
      },
    };
    for (const [name, thrower] of Object.entries(throwers)) {
      printed = [];
      const run = appWith(() => {
        thrower();
        throw new Error("unreachable");
      });
      const res = await run();
      expect(res.status, name).toBe(500);
      expect(printed.join("\n"), name).not.toContain(SECRET);
      expect(logged()[0], name).toContain("message withheld");
      expect(logged()[0], name).toMatch(/\n\s+at .*server-errors\.test\.ts:\d+:\d+/);
      if (name === "caused") expect(logged()[0]).toContain("caused by Error [EAUTH]");
    }
  });

  it("Drizzle's wrapped errors: the statement, which only has placeholders, and the cause", async () => {
    const cause = Object.assign(new Error("UNIQUE constraint failed: stacks.name"), { name: "SqliteError", code: "SQLITE_CONSTRAINT_UNIQUE" });
    await appWith(() => {
      throw new DrizzleQueryError('insert into "stacks" ("name", "env_file") values (?, ?)', ["shop", SECRET], cause);
    })();
    expect(logged()[0]).toContain('failed query: insert into "stacks" ("name", "env_file") values (?, ?)');
    expect(logged()[0]).toContain("caused by SqliteError [SQLITE_CONSTRAINT_UNIQUE]: UNIQUE constraint failed: stacks.name");
    expect(printed.join("\n")).not.toContain(SECRET);
  });

  it("something thrown that isn't an Error is still a logged JSON 500", async () => {
    const run = appWith(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw SECRET;
    });
    const res = await run();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { code: "internal", message: "Internal server error" } });
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toContain("a string was thrown");
    expect(logged()[0]).toContain(`(request ${res.headers.get("x-request-id")})`);
    expect(printed.join("\n")).not.toContain(SECRET);
  });

  it("a 500 answered without throwing, or thrown on purpose, is logged too; expected failures aren't", async () => {
    const run = async (handler: (c: Context<AppEnv>) => Response) => {
      printed = [];
      return (await appWith(handler)()).status;
    };
    expect(await run((c) => c.json({}, 500))).toBe(500);
    expect(logged()).toEqual([expect.stringMatching(/^\[api\] 500 POST \/api\/tests\/:testId\/run \(request [0-9a-f-]{36}\)\n\s+answered without an error to show$/)]);

    expect(await run(() => { throw new AppError(500, "internal", "The test delivery disappeared"); })).toBe(500);
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toContain("AppError: The test delivery disappeared");

    for (const [status, error] of [[404, errors.notFound()], [409, errors.conflict("taken")], [503, errors.dockerUnavailable()]] as const) {
      expect(await run(() => { throw error; })).toBe(status);
      expect(printed).toEqual([]);
    }
  });

  it("an unreachable Docker host stays a 503 and out of the log", async () => {
    const h = createHarness();
    const a = h.environments.create({ name: "alpha", endpoint: SOCK });
    h.docker.set(SOCK, failingDocker(errno("ECONNREFUSED")));
    await h.createUser("admin@example.com", [{ role: "admin" }]);
    const { cookie } = await h.login("admin@example.com");
    printed = [];
    const res = await h.app.request(`/api/environments/${a.id}/containers`, { headers: { cookie } });
    expect(res.status).toBe(503);
    expect(res.headers.get("x-request-id")).toMatch(UUID);
    expect(logged()).toEqual([]);
  });

  it("the auth library's own failures: same entry, without the email, the password or any hash", async () => {
    const h = createHarness();
    await h.createUser("admin@example.com", [{ role: "admin" }]);
    h.db.run(sql`create trigger full before insert on sessions begin select raise(abort, 'no such column: disk'); end`);
    printed = [];
    const res = await h.app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ email: "admin@example.com", password: "not-checked-here-but-secret" }),
    });
    // The wrong password is an expected failure; the right one reaches the broken insert.
    expect(res.status).toBe(401);
    expect(logged()).toEqual([]);
    expect((await h.login("admin@example.com")).res.status).toBe(500);
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toMatch(/^\[api\] 500 POST \/api\/auth\/sign-in\/email \(request [0-9a-f-]{36}\)\n/);
    expect(logged()[0]).toMatch(/\n\s+at /);
    const all = printed.join("\n");
    expect(all).not.toContain("admin@example.com");
    // Session tokens and password hashes are long runs of random characters.
    expect(all.replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "").match(/(?<![\w/.@+-])[A-Za-z0-9]{32,}(?![\w/.@+-])/g)).toBeNull();
  });

  it("a page the UI server fails: logged with the id the UI server got, never one the browser made up", async () => {
    const seen: (string | undefined)[] = [];
    const next = createServer((req, res) => {
      seen.push(req.headers["x-request-id"] as string | undefined);
      res.writeHead(500).end("Internal Server Error");
    }).listen(0, "127.0.0.1");
    closers.push(() => next.close());
    await new Promise((r) => next.once("listening", r));
    const target = `http://127.0.0.1:${(next.address() as AddressInfo).port}`;
    const app = createHarness().appWith((custom) => custom.all("*", proxyToNext(target)));
    const res = await app.request(`/env/3b1f0c1e-5a64-4c1e-9a53-0d3f6f3f2b11/stacks/${SECRET}?q=${SECRET}`, { headers: { "x-request-id": "made-up" } });
    expect(res.status).toBe(500);
    const id = res.headers.get("x-request-id") ?? "";
    expect(id).toMatch(UUID);
    expect(seen).toEqual([id]);
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toContain(`[api] 500 GET /env/:id/stacks/:id (request ${id})\n`);
    expect(logged()[0]).toContain("the UI server answered it");
    expect(printed.join("\n")).not.toContain(SECRET);
  });

  it("the UI server not answering at all: logged with the connection error", async () => {
    const app = createHarness().appWith((custom) => custom.all("*", proxyToNext("http://127.0.0.1:1")));
    const res = await app.request("/login");
    expect(res.status).toBe(500);
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toContain("[api] 500 GET /login (request ");
    expect(logged()[0]).toMatch(/TypeError: fetch failed[\s\S]*caused by/);
  });
});
