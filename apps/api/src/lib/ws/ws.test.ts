import { eq, schema } from "@rampart/db";
import type { Role } from "@rampart/shared";
import { afterEach, describe, expect, it } from "vitest";
import { frame, waitFor } from "../../test/docker-frames.ts";
import { createHarness, FakeEngine, onlineDocker } from "../../test/harness.ts";
import { DEFAULT_EXEC_TIMEOUTS, TYPEAHEAD_MAX_BYTES } from "../../modules/exec/session.ts";
import { SHELL_WRAPPER } from "../../modules/exec/wrapper.ts";

const SOCK = "unix:///var/run/a.sock";
const OTHER = "unix:///var/run/b.sock";
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (stops.length) await stops.pop()?.();
});

type Grant = { role: Role; env?: "a" | "b" };

async function setup(users: Record<string, Grant[]>, opts: Parameters<typeof createHarness>[0] = {}) {
  const h = createHarness(opts);
  const engine = new FakeEngine();
  const web = engine.add({ name: "web", image: "shop:1" });
  const priv = engine.add({ name: "priv", image: "tool:1", privileged: true, user: "" });
  const self = engine.add({ name: "rampart", image: "rampart:dev", labels: { "rampart.self": "true" } });
  const stopped = engine.add({ name: "stopped", image: "job:1", state: "exited" });
  h.docker.set(SOCK, onlineDocker({}, engine));
  h.docker.set(OTHER, onlineDocker({}, new FakeEngine()));
  const a = h.environments.create({ name: "alpha", endpoint: SOCK });
  const b = h.environments.create({ name: "bravo", endpoint: OTHER });
  const envs = { a: a.id, b: b.id };
  const cookie: Record<string, string> = {};
  const ids: Record<string, string> = {};
  for (const [name, grants] of Object.entries(users)) {
    const u = await h.createUser(`${name}@example.com`, grants.map((g) => ({ role: g.role, ...(g.env ? { environmentId: envs[g.env] } : {}) })));
    ids[name] = u.id;
    cookie[name] = (await h.login(`${name}@example.com`)).cookie;
  }
  const server = await h.listen();
  stops.push(server.close);
  const url = (kind: "logs" | "exec", container = web, query = "", env = a.id) =>
    `${server.ws}/ws/environments/${env}/containers/${container}/${kind}${query ? `?${query}` : ""}`;
  return { h, engine, a, b, cookie, ids, url, c: { web, priv, self, stopped } };
}

const opened = <T extends { status: number }>(r: T) => {
  if (r.status !== 101) throw new Error(`expected an open socket, got ${r.status}`);
  return r as Extract<T, { status: 101 }> & { ws: import("ws").WebSocket; json: any[]; binary: Buffer[]; closed: Promise<{ code: number; reason: string }> };
};

describe("WebSocket upgrade security", () => {
  it("checks the Origin (cross-site WebSocket hijacking)", async () => {
    const { h, cookie, url } = await setup({ op: [{ role: "operator" }] });
    expect((await h.openSocket(url("logs"), { cookie: cookie.op, origin: "https://evil.example" })).status).toBe(403);
    expect((await h.openSocket(url("logs"), { cookie: cookie.op, origin: null })).status).toBe(403);
    expect((await h.openSocket(url("logs"), { cookie: cookie.op, origin: "http://localhost:3000.evil.example" })).status).toBe(403);
    expect((await h.openSocket(url("logs"), { cookie: cookie.op })).status).toBe(101);
    // Refusals are audited like any request.
    expect(h.auditRows().filter((r) => r.action === "logs.opened").map((r) => r.outcome)).toEqual(["denied", "denied", "denied", "success"]);
  });

  it("requires a session", async () => {
    const { h, url } = await setup({});
    expect((await h.openSocket(url("logs"))).status).toBe(401);
    expect((await h.openSocket(url("exec"))).status).toBe(401);
  });

  it("enforces permissions per role and per environment", async () => {
    const { h, cookie, url, b } = await setup({
      admin: [{ role: "admin" }],
      op: [{ role: "operator" }],
      viewer: [{ role: "viewer" }],
      scopedOp: [{ role: "operator", env: "a" }],
    });
    const status = async (who: string, kind: "logs" | "exec", env?: string) =>
      (await h.openSocket(url(kind, undefined, "", env), { cookie: cookie[who] })).status;
    expect(await status("viewer", "logs")).toBe(403); // logs often contain secrets
    expect(await status("op", "logs")).toBe(101);
    expect(await status("op", "exec")).toBe(403);
    expect(await status("admin", "exec")).toBe(101);
    expect(await status("scopedOp", "logs")).toBe(101);
    expect(await status("scopedOp", "logs", b.id)).toBe(403);
  });

  it("caps open sockets per user and rate-limits connection attempts", async () => {
    const { h, cookie, url } = await setup({ op: [{ role: "operator" }], admin: [{ role: "admin" }] });
    for (let i = 0; i < 10; i++) opened(await h.openSocket(url("logs"), { cookie: cookie.op }));
    expect((await h.openSocket(url("logs"), { cookie: cookie.op })).status).toBe(429);
    for (let i = 0; i < 3; i++) opened(await h.openSocket(url("exec"), { cookie: cookie.admin }));
    expect((await h.openSocket(url("exec"), { cookie: cookie.admin })).status).toBe(429);

    const limited = await setup({ op: [{ role: "operator" }] }, { wsConnectLimit: { max: 3, windowMs: 60_000 } });
    const results = [];
    for (let i = 0; i < 4; i++) results.push((await limited.h.openSocket(limited.url("logs"), { cookie: limited.cookie.op })).status);
    expect(results).toEqual([101, 101, 101, 429]);
  });
});

describe("closing sockets when access ends", () => {
  it("closes on sign-out, immediately", async () => {
    const { h, cookie, url } = await setup({ op: [{ role: "operator" }] });
    const s = opened(await h.openSocket(url("logs"), { cookie: cookie.op }));
    await h.request(h.app, "/api/auth/sign-out", { json: {}, cookie: cookie.op });
    expect(await s.closed).toEqual({ code: 4001, reason: "session_revoked" });
  });

  it("closes when the session disappears behind the API's back (e.g. the reset-password CLI)", async () => {
    const { h, cookie, url, ids } = await setup({ op: [{ role: "operator" }] });
    const s = opened(await h.openSocket(url("logs"), { cookie: cookie.op }));
    h.db.delete(schema.sessions).where(eq(schema.sessions.userId, ids.op as string)).run();
    h.sockets.revalidate(); // the periodic check
    expect(await s.closed).toEqual({ code: 4001, reason: "session_revoked" });
  });

  it("closes when the user's role no longer grants the permission", async () => {
    const { h, cookie, url, ids } = await setup({ op: [{ role: "operator" }] });
    const s = opened(await h.openSocket(url("logs"), { cookie: cookie.op }));
    h.db.update(schema.userRoles).set({ roleId: "viewer" }).where(eq(schema.userRoles.userId, ids.op as string)).run();
    h.sockets.revalidate();
    expect(await s.closed).toEqual({ code: 4003, reason: "permission_revoked" });
  });
});

describe("logs socket", () => {
  it("streams demultiplexed lines with the requested options, and audits once", async () => {
    const { h, engine, cookie, url, c } = await setup({ op: [{ role: "operator" }] });
    const s = opened(await h.openSocket(url("logs", c.web, "tail=50&timestamps=true&stderr=true"), { cookie: cookie.op }));
    await waitFor(() => engine.logCalls.length === 1, 3000, "docker logs call");
    expect(engine.logCalls[0]?.opts).toMatchObject({ follow: true, tail: 50, timestamps: true, stdout: true, stderr: true });

    const docker = engine.logStream(c.web);
    docker.write(frame("stdout", "2026-12-02T10:00:00Z GET / 200\n"));
    docker.write(frame("stderr", "2026-12-02T10:00:01Z warn: slow\n"));
    await waitFor(() => s.json.flatMap((m) => m.lines ?? []).length === 2, 3000, "log lines");
    expect(s.json.flatMap((m) => m.lines)).toEqual([
      { stream: "stdout", ts: "2026-12-02T10:00:00Z", line: "GET / 200" },
      { stream: "stderr", ts: "2026-12-02T10:00:01Z", line: "warn: slow" },
    ]);

    const rows = h.auditRows().filter((r) => r.action === "logs.opened");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.metadata).toMatchObject({ name: "web", options: { tail: 50, follow: true, timestamps: true } });
    expect(JSON.stringify(h.auditRows())).not.toContain("GET / 200");
  });

  it("downloads logs over HTTP with the same filters, audited", async () => {
    const { h, engine, cookie, a, c } = await setup({ op: [{ role: "operator" }], viewer: [{ role: "viewer" }] });
    engine.logBuffers.set(c.web, Buffer.concat([frame("stdout", "one\n"), frame("stderr", "two\n")]));
    const path = `/api/environments/${a.id}/containers/${c.web}/logs?tail=100&timestamps=false`;
    expect((await h.request(h.app, path, { cookie: cookie.viewer })).status).toBe(403);
    const res = await h.request(h.app, path, { cookie: cookie.op });
    expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="web-.*\.log"/);
    expect(await res.text()).toBe("stdout one\nstderr two\n");
    expect(engine.logCalls.at(-1)?.opts).toMatchObject({ follow: false, tail: 100 });
    expect(h.auditRows().at(-1)).toMatchObject({ action: "logs.downloaded", metadata: { lines: 2, truncated: false } });
  });
});

describe("exec socket", () => {
  const marker = (h: ReturnType<typeof createHarness>) =>
    h.auditRows().find((r) => r.action === "exec.started" && r.outcome === "success")?.metadata.session as string;

  it("runs a shell, relays input/output and resizes, and cleans up on disconnect", async () => {
    const { h, engine, cookie, url, c } = await setup({ admin: [{ role: "admin" }] });
    const s = opened(await h.openSocket(url("exec", c.web, "shell=bash&cols=100&rows=30"), { cookie: cookie.admin }));
    await waitFor(() => s.json.some((m) => m.type === "ready"), 3000, "ready");
    expect(s.json[0]).toMatchObject({ type: "ready", shell: "bash", user: "root", root: true, privileged: false });

    const [shell] = engine.shells();
    if (!shell?.peer) throw new Error("no shell");
    expect(shell.opts).toMatchObject({ Cmd: ["/bin/sh", "-c", SHELL_WRAPPER, "bash"], Tty: true, Env: expect.arrayContaining([`RAMPART_EXEC=${marker(h)}`]) });
    expect(shell.opts.User).toBeUndefined(); // container default

    s.ws.send(Buffer.from("echo secret-typed\n"));
    await waitFor(() => Buffer.concat(shell.input).toString().includes("secret-typed"), 3000, "input");
    shell.peer.write("secret-output\r\n");
    await waitFor(() => Buffer.concat(s.binary).toString().includes("secret-output"), 3000, "output");
    expect(Buffer.concat(s.binary).toString()).not.toContain("RAMPART_PID");
    s.ws.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
    await waitFor(() => shell.resizes.some((r) => r.w === 120 && r.h === 40), 3000, "resize");

    s.ws.close();
    await waitFor(() => h.auditRows().some((r) => r.action === "exec.ended"), 3000, "exec.ended");
    const [cleanup] = engine.cleanups();
    expect(cleanup?.opts).toMatchObject({ User: "0", Cmd: expect.arrayContaining(["42", marker(h)]) });
    expect(shell.running).toBe(false);

    const ended = h.auditRows().find((r) => r.action === "exec.ended");
    expect(ended?.metadata).toMatchObject({ session: marker(h), reason: "client_closed", cleaned: true, shell: "bash" });
    const started = h.auditRows().find((r) => r.action === "exec.started");
    expect(started?.metadata).toMatchObject({ shell: "bash", user: "(container default)", name: "web" });
    const text = JSON.stringify(h.auditRows());
    expect(text).not.toContain("secret-typed");
    expect(text).not.toContain("secret-output");
  });

  it("holds typeahead until the shell prints its prompt (shells discard input while starting)", async () => {
    const { h, engine, cookie, url, c } = await setup({ admin: [{ role: "admin" }] }, { execTimeouts: { ...DEFAULT_EXEC_TIMEOUTS, typeaheadHoldMs: 60_000 } });
    engine.shellGreeting = "RAMPART_PID=42\r\n"; // marker only: the shell hasn't started yet
    const s = opened(await h.openSocket(url("exec", c.web), { cookie: cookie.admin }));
    await waitFor(() => s.json.some((m) => m.type === "ready"), 3000, "ready");
    const [shell] = engine.shells();
    if (!shell?.peer) throw new Error("no shell");

    s.ws.send(Buffer.from("echo "));
    s.ws.send(Buffer.from("early\n"));
    await new Promise((r) => setTimeout(r, 150));
    expect(shell.input).toEqual([]); // held, not lost

    shell.peer.write("/ # ");
    await waitFor(() => Buffer.concat(shell.input).toString() === "echo early\n", 3000, "released in order");
    s.ws.send(Buffer.from("x"));
    await waitFor(() => Buffer.concat(shell.input).toString() === "echo early\nx", 3000, "then flows directly");
    s.ws.close();
  });

  it("holds keys while the shell waits for a cursor-position answer, then sends the answer first", async () => {
    const { h, engine, cookie, url, c } = await setup(
      { admin: [{ role: "admin" }] },
      { execTimeouts: { ...DEFAULT_EXEC_TIMEOUTS, cursorReplyWaitMs: 400 } },
    );
    engine.shellGreeting = "RAMPART_PID=42\r\n/ # \x1b"; // query split across chunks
    const s = opened(await h.openSocket(url("exec", c.web), { cookie: cookie.admin }));
    await waitFor(() => s.json.some((m) => m.type === "ready"), 3000, "ready");
    const [shell] = engine.shells();
    if (!shell?.peer) throw new Error("no shell");
    const input = () => Buffer.concat(shell.input).toString("latin1");

    shell.peer.write("[6n");
    await waitFor(() => Buffer.concat(s.binary).toString().includes("\x1b[6n"), 3000, "query relayed");
    s.ws.send(Buffer.from("ec"));
    s.ws.send(Buffer.from("ho"));
    await new Promise((r) => setTimeout(r, 100));
    expect(input()).toBe(""); // held while the query is outstanding
    s.ws.send(Buffer.from("\x1b[1;5R"));
    await waitFor(() => input() === "\x1b[1;5Recho", 3000, "answer, then the held keys");
    s.ws.send(Buffer.from(" hi\n"));
    await waitFor(() => input() === "\x1b[1;5Recho hi\n", 3000, "flows again");

    // Next prompt: a terminal that never answers only delays keys by the wait limit.
    shell.peer.write("hi\r\n/ # \x1b[6n");
    await waitFor(() => Buffer.concat(s.binary).toString().endsWith("\x1b[6n"), 3000, "second query");
    s.ws.send(Buffer.from("ls\n"));
    await new Promise((r) => setTimeout(r, 100));
    expect(input()).toBe("\x1b[1;5Recho hi\n");
    await waitFor(() => input().endsWith("ls\n"), 3000, "released after the wait limit");
    s.ws.close();
  });

  it("keeps holding when the cursor query follows the prompt as a separate write", async () => {
    const { h, engine, cookie, url, c } = await setup({ admin: [{ role: "admin" }] });
    engine.shellGreeting = "RAMPART_PID=42\r\n";
    const s = opened(await h.openSocket(url("exec", c.web), { cookie: cookie.admin }));
    await waitFor(() => s.json.some((m) => m.type === "ready"), 3000, "ready");
    const [shell] = engine.shells();
    if (!shell?.peer) throw new Error("no shell");
    const input = () => Buffer.concat(shell.input).toString("latin1");

    s.ws.send(Buffer.from("setsid sle")); // typed as soon as "ready" arrived
    shell.peer.write("~ $ ");
    await new Promise((r) => setTimeout(r, 30));
    shell.peer.write("\x1b[6n");
    await new Promise((r) => setTimeout(r, 150));
    expect(input()).toBe(""); // not released into the window ash mangles
    s.ws.send(Buffer.from("\x1b[3;5R"));
    await waitFor(() => input() === "\x1b[3;5Rsetsid sle", 3000, "answer, then the keys");
    s.ws.close();
  });

  it("releases typeahead after the hold limit if the shell prints nothing, and caps it", async () => {
    const { h, engine, cookie, url, c } = await setup({ admin: [{ role: "admin" }] }, { execTimeouts: { ...DEFAULT_EXEC_TIMEOUTS, typeaheadHoldMs: 300 } });
    engine.shellGreeting = "";
    const s = opened(await h.openSocket(url("exec", c.web), { cookie: cookie.admin }));
    await waitFor(() => s.json.some((m) => m.type === "ready"), 3000, "ready");
    const [shell] = engine.shells();
    const chunk = Buffer.alloc(40 * 1024, "a");
    s.ws.send(chunk);
    s.ws.send(chunk); // past TYPEAHEAD_MAX_BYTES: dropped
    s.ws.send(Buffer.from("b"));
    await waitFor(() => (shell?.input.length ?? 0) > 0, 3000, "released by timer");
    expect(Buffer.concat(shell?.input ?? []).length).toBe(chunk.length + 1);
    expect(Buffer.concat(shell?.input ?? []).length).toBeLessThanOrEqual(TYPEAHEAD_MAX_BYTES);
    s.ws.close();
  });

  it("refuses malicious shell and user values before anything runs", async () => {
    const { h, engine, cookie, url, c } = await setup({ admin: [{ role: "admin" }] });
    for (const q of ["shell=sh%3B%20id", "shell=%2Fbin%2Fzsh", "user=root%3Bid", "user=%24(id)", "user=a%20b"]) {
      expect((await h.openSocket(url("exec", c.web, q), { cookie: cookie.admin })).status, q).toBe(400);
    }
    expect(engine.execs).toEqual([]);
    // A valid override goes to Docker's User field only; the command is unchanged.
    opened(await h.openSocket(url("exec", c.web, "user=1000%3A1000"), { cookie: cookie.admin }));
    await waitFor(() => engine.shells().length === 1, 3000, "shell");
    expect(engine.shells()[0]?.opts).toMatchObject({ User: "1000:1000", Cmd: ["/bin/sh", "-c", SHELL_WRAPPER, "/bin/sh"] });
  });

  it("cleans up as root, then as a non-root session user (root can't read their environ)", async () => {
    const { h, engine, cookie, url, c } = await setup({ admin: [{ role: "admin" }] });
    const app = engine.add({ name: "app", image: "app:1", user: "app" }); // non-root default user
    const cases = [
      { container: c.web, query: "user=nobody", passes: [{ User: "0" }, { User: "nobody" }] },
      { container: app, query: "", passes: [{ User: "0" }, { User: undefined }] }, // container default
      { container: app, query: "user=root", passes: [{ User: "0" }] },
      { container: c.web, query: "", passes: [{ User: "0" }] }, // default is root
    ];
    for (const [i, t] of cases.entries()) {
      const s = opened(await h.openSocket(url("exec", t.container, t.query), { cookie: cookie.admin }));
      await waitFor(() => s.json.some((m) => m.type === "ready"), 3000, `ready ${i}`);
      const before = engine.cleanups().length;
      s.ws.close();
      await waitFor(() => h.auditRows().filter((r) => r.action === "exec.ended").length === i + 1, 3000, `ended ${i}`);
      const passes = engine.cleanups().slice(before);
      expect(passes.map((p) => ({ User: p.opts.User })), t.query || "default").toEqual(t.passes);
      // The user's pass looks up by marker only; the sid kill is root's job.
      if (passes[1]) expect(passes[1].opts.Cmd[4]).toBe("");
    }
    expect(h.auditRows().filter((r) => r.action === "exec.ended").every((r) => r.metadata.cleaned === true)).toBe(true);
  });

  it("never opens a terminal in Rampart's own container, even with force", async () => {
    const { h, engine, cookie, url, c } = await setup({ admin: [{ role: "admin" }] });
    expect((await h.openSocket(url("exec", c.self), { cookie: cookie.admin })).status).toBe(403);
    expect((await h.openSocket(url("exec", c.self, "force=true"), { cookie: cookie.admin })).status).toBe(403);
    expect(engine.execs).toEqual([]);
    expect((await h.openSocket(url("exec", c.stopped), { cookie: cookie.admin })).status).toBe(409);
  });

  it("flags privileged containers in the ready message", async () => {
    const { h, cookie, url, c } = await setup({ admin: [{ role: "admin" }] });
    const s = opened(await h.openSocket(url("exec", c.priv), { cookie: cookie.admin }));
    await waitFor(() => s.json.some((m) => m.type === "ready"), 3000, "ready");
    expect(s.json[0]).toMatchObject({ privileged: true, root: true });
  });

  it("warns, then closes an idle session and cleans up", async () => {
    const { h, engine, cookie, url } = await setup(
      { admin: [{ role: "admin" }] },
      { execTimeouts: { idleMs: 400, idleWarningMs: 200, maxMs: 60_000, maxWarningMs: 1_000 } },
    );
    const s = opened(await h.openSocket(url("exec"), { cookie: cookie.admin }));
    expect(await s.closed).toEqual({ code: 4008, reason: "idle_timeout" });
    expect(s.json.map((m) => m.type)).toEqual(["ready", "warning", "ended"]);
    expect(s.json[1]).toMatchObject({ reason: "idle", closesInMs: 200 });
    expect(engine.cleanups()).toHaveLength(1);
    await waitFor(() => h.auditRows().some((r) => r.action === "exec.ended"), 3000, "exec.ended");
    expect(h.auditRows().find((r) => r.action === "exec.ended")?.metadata.reason).toBe("idle_timeout");
  });

  it("closes at the hard limit even with activity", async () => {
    const { h, cookie, url } = await setup(
      { admin: [{ role: "admin" }] },
      { execTimeouts: { idleMs: 60_000, idleWarningMs: 1_000, maxMs: 500, maxWarningMs: 300 } },
    );
    const s = opened(await h.openSocket(url("exec"), { cookie: cookie.admin }));
    const typing = setInterval(() => s.ws.readyState === 1 && s.ws.send(Buffer.from("x")), 50);
    const closed = await s.closed;
    clearInterval(typing);
    expect(closed).toEqual({ code: 4009, reason: "max_duration" });
    expect(s.json.find((m) => m.type === "warning")).toMatchObject({ reason: "max_duration", closesInMs: 300 });
  });

  it("ends when the shell exits, still running the cleanup (background jobs)", async () => {
    const { h, engine, cookie, url } = await setup({ admin: [{ role: "admin" }] });
    const s = opened(await h.openSocket(url("exec"), { cookie: cookie.admin }));
    await waitFor(() => engine.shells().length === 1, 3000, "shell");
    engine.shells()[0]?.peer?.end();
    expect(await s.closed).toMatchObject({ reason: "process_exited" });
    expect(engine.cleanups()).toHaveLength(1);
  });

  it("reports a failed start", async () => {
    const { h, engine, cookie, url } = await setup({ admin: [{ role: "admin" }] });
    engine.failNextExecStart = new Error("OCI runtime exec failed: exec: \"/bin/sh\": stat /bin/sh: no such file or directory");
    const s = opened(await h.openSocket(url("exec"), { cookie: cookie.admin }));
    expect(await s.closed).toEqual({ code: 4010, reason: "start_failed" });
    await waitFor(() => h.auditRows().some((r) => r.action === "exec.ended"), 3000, "exec.ended");
    expect(h.auditRows().find((r) => r.action === "exec.ended")).toMatchObject({ outcome: "error", metadata: { reason: "start_failed" } });
  });

  it("ends the shell (and cleans up) when the user signs out", async () => {
    const { h, engine, cookie, url } = await setup({ admin: [{ role: "admin" }] });
    const s = opened(await h.openSocket(url("exec"), { cookie: cookie.admin }));
    await waitFor(() => engine.shells().length === 1, 3000, "shell");
    await h.request(h.app, "/api/auth/sign-out", { json: {}, cookie: cookie.admin });
    expect(await s.closed).toEqual({ code: 4001, reason: "session_revoked" });
    expect(engine.shells()[0]?.running).toBe(false);
  });
});

describe("presence socket", () => {
  const presence = async (opts: Parameters<typeof setup>[1] = {}) => {
    const s = await setup({ viewer: [{ role: "viewer" }], admin: [{ role: "admin" }] }, opts);
    const server = await s.h.listen();
    stops.push(server.close);
    return { ...s, url: `${server.ws}/ws/presence` };
  };

  it("stays open for any signed-in user, and says nothing until the ping", async () => {
    const { h, cookie, url } = await presence();
    const s = opened(await h.openSocket(url, { cookie: cookie.viewer }));
    await new Promise((r) => setTimeout(r, 50));
    expect(s.ws.readyState).toBe(s.ws.OPEN);
    expect(s.json).toEqual([]);
    expect(h.sockets.size).toBe(0); // not counted toward the server-wide cap of logs/exec/jobs sockets
    s.ws.close();
  });

  it("checks the Origin, and without a session opens only to close with session_revoked", async () => {
    const { h, cookie, url } = await presence();
    expect((await h.openSocket(url, { cookie: cookie.viewer, origin: "https://evil.example" })).status).toBe(403);
    const anonymous = opened(await h.openSocket(url));
    expect(await anonymous.closed).toEqual({ code: 4001, reason: "session_revoked" });
  });

  it("closes with session_revoked on sign-out, and with server_shutdown when the API stops", async () => {
    const { h, cookie, url } = await presence();
    const viewer = opened(await h.openSocket(url, { cookie: cookie.viewer }));
    const admin = opened(await h.openSocket(url, { cookie: cookie.admin }));
    await h.request(h.app, "/api/auth/sign-out", { json: {}, cookie: cookie.viewer });
    expect(await viewer.closed).toEqual({ code: 4001, reason: "session_revoked" });
    await h.sockets.closeAll();
    expect(await admin.closed).toEqual({ code: 4012, reason: "server_shutdown" });
  });

  it("tells only tabs that may read the environment that its containers changed, and nothing more", async () => {
    const s = await setup({ admin: [{ role: "admin" }], onlyB: [{ role: "viewer", env: "b" }] });
    const server = await s.h.listen();
    stops.push(server.close);
    const url = `${server.ws}/ws/presence`;
    const admin = opened(await s.h.openSocket(url, { cookie: s.cookie.admin }));
    const onlyB = opened(await s.h.openSocket(url, { cookie: s.cookie.onlyB }));
    s.h.sockets.notify({ type: "containers", envId: s.a.id }, "containers:read");
    s.h.sockets.notify({ type: "containers", envId: s.b.id }, "containers:read");
    await waitFor(() => admin.json.length === 2 && onlyB.json.length === 1, 1000, "messages");
    expect(admin.json).toEqual([
      { type: "containers", envId: s.a.id },
      { type: "containers", envId: s.b.id },
    ]);
    expect(onlyB.json).toEqual([{ type: "containers", envId: s.b.id }]);
    // A disabled account hears nothing (deny by default, like the routes).
    s.h.sockets.allowed = (userId) => userId !== s.ids.admin;
    s.h.sockets.notify({ type: "containers", envId: s.b.id }, "containers:read");
    await waitFor(() => onlyB.json.length === 2, 1000, "onlyB told");
    expect(admin.json).toHaveLength(2);
  });

  it("has its own connection budget: browsing never uses up the logs' and terminals', nor the other way round", async () => {
    // A page load is one presence socket: 40 in a minute is someone in a hurry, not a flood.
    const { h, a, cookie, url } = await presence({ wsConnectLimit: { max: 30, windowMs: 60_000 } });
    const base = url.replace("/ws/presence", `/ws/environments/${a.id}/containers`);
    for (let i = 0; i < 40; i++) {
      const s = opened(await h.openSocket(url, { cookie: cookie.admin }));
      s.ws.close();
      await s.closed;
    }
    // 30 a minute for the rest, untouched by those 40.
    const statuses: (number | undefined)[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await h.openSocket(`${base}/nope/logs`, { cookie: cookie.admin })).status);
    expect(statuses.slice(0, 30)).not.toContain(429);
    expect(statuses[30]).toBe(429);
    opened(await h.openSocket(url, { cookie: cookie.admin })).ws.close();
  });

  it("still refuses a flood: 120 connections a minute per user", async () => {
    const { h, cookie, url } = await presence();
    const connect = async (who: string | undefined) => {
      const s = await h.openSocket(url, { cookie: who });
      if (s.status === 101) {
        opened(s).ws.close();
        await opened(s).closed;
      }
      return s.status;
    };
    for (let i = 0; i < 120; i++) expect(await connect(cookie.viewer)).toBe(101);
    expect(await connect(cookie.viewer)).toBe(429);
    expect(await connect(cookie.admin)).toBe(101); // each user has their own
  });

  it("caps tabs per user", async () => {
    const { h, cookie, url } = await presence();
    for (let i = 0; i < 20; i++) opened(await h.openSocket(url, { cookie: cookie.viewer }));
    expect((await h.openSocket(url, { cookie: cookie.viewer })).status).toBe(429);
    opened(await h.openSocket(url, { cookie: cookie.admin })).ws.close();
  });
});
