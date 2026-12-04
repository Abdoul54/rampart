import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChildSupervisor, httpReady } from "./supervisor.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 5_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(10);
  }
  return false;
}
async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as { port: number };
  await new Promise((r) => srv.close(r));
  return port;
}

const dirs: string[] = [];
const sups: ChildSupervisor[] = [];
afterEach(async () => {
  while (sups.length) await sups.pop()?.stop(500);
  while (dirs.length) rmSync(dirs.pop() ?? "", { recursive: true, force: true });
});

/** A child script in a temp dir; returns its path and the dir (for marker files). */
function script(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "bh-sup-"));
  dirs.push(dir);
  const file = join(dir, "child.mjs");
  writeFileSync(file, body);
  return { file, dir };
}
function supervise(file: string, extra: Partial<ConstructorParameters<typeof ChildSupervisor>[0]> = {}) {
  const lines: string[] = [];
  const sup = new ChildSupervisor({
    name: "test",
    command: process.execPath,
    args: [file],
    env: { PATH: process.env.PATH ?? "" },
    ready: async () => true,
    readyPollMs: 10,
    initialBackoffMs: 40,
    maxBackoffMs: 160,
    log: (l) => lines.push(l),
    ...extra,
  });
  sups.push(sup);
  return { sup, lines };
}

describe("ChildSupervisor", () => {
  it("restarts a crashing child with exponential backoff, capped", async () => {
    const { file, dir } = script(`import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(join("DIR", "starts"))}.replace("DIR", process.env.DIR), Date.now() + "\\n"); process.exit(3);`);
    const { sup, lines } = supervise(file, { env: { PATH: process.env.PATH ?? "", DIR: dir }, stableAfterMs: 60_000 });
    sup.start();
    const starts = () => readFileSync(join(dir, "starts"), "utf8").trim().split("\n").map(Number);
    expect(await until(() => { try { return starts().length >= 5; } catch { return false; } }, 5_000)).toBe(true);
    await sup.stop();
    const t = starts();
    const gaps = t.slice(1).map((v, i) => v - (t[i] ?? 0));
    // 40, 80, 160, 160 (capped), each plus process start time.
    expect(gaps[0]).toBeGreaterThanOrEqual(40);
    expect(gaps[1]).toBeGreaterThanOrEqual(80);
    expect(gaps[2]).toBeGreaterThanOrEqual(160);
    expect(gaps[3]).toBeGreaterThanOrEqual(160);
    expect(gaps[3]).toBeLessThan(160 * 2 + 400);
    expect(lines.some((l) => /exited \(code 3\).*restarting in 40 ms/.test(l))).toBe(true);
    expect(sup.restarts).toBeGreaterThanOrEqual(4);
  });

  it("a stable run resets the backoff", async () => {
    let now = 0;
    const { file } = script(`setTimeout(() => process.exit(1), 30);`);
    const { sup, lines } = supervise(file, { now: () => now, stableAfterMs: 1_000, initialBackoffMs: 20 });
    sup.start();
    expect(await until(() => lines.filter((l) => l.includes("restarting in")).length >= 2)).toBe(true);
    expect(lines.filter((l) => l.includes("restarting in")).slice(0, 2).map((l) => /in (\d+) ms/.exec(l)?.[1])).toEqual(["20", "40"]);
    // The third run "lasts" past stableAfterMs: back to the first delay.
    expect(await until(() => sup.restarts >= 2)).toBe(true);
    now += 5_000;
    expect(await until(() => lines.filter((l) => l.includes("restarting in")).length >= 3)).toBe(true);
    expect(/in (\d+) ms/.exec(lines.filter((l) => l.includes("restarting in"))[2] ?? "")?.[1]).toBe("20");
  });

  it("reports up once ready; unhealthy only after being down for unhealthyAfterMs", async () => {
    const port = await freePort();
    const { file } = script(`import { createServer } from "node:http"; createServer((q, s) => s.end("ok")).listen(${port}, "127.0.0.1");`);
    let now = 1_000;
    const { sup } = supervise(file, { ready: httpReady(`http://127.0.0.1:${port}/`), now: () => now, unhealthyAfterMs: 60_000 });
    expect(sup.healthy()).toBe(false); // not started
    sup.start();
    expect(sup.state()).toBe("starting");
    expect(sup.healthy()).toBe(true); // within the grace
    expect(await until(() => sup.state() === "up")).toBe(true);
    expect(sup.healthy()).toBe(true);

    // Killed from outside: restarting, still healthy for a while, then not.
    process.kill(sup.pid ?? 0, "SIGKILL");
    expect(await until(() => sup.state() !== "up")).toBe(true);
    expect(sup.healthy()).toBe(true);
    now += 61_000;
    expect(sup.healthy()).toBe(false);
    expect(await until(() => sup.state() === "up", 5_000)).toBe(true);
    expect(sup.healthy()).toBe(true);
  });

  it("stop() forwards SIGTERM and waits; no restart afterwards", async () => {
    const { file, dir } = script(`import { writeFileSync } from "node:fs"; process.on("SIGTERM", () => { writeFileSync(process.env.DIR + "/term", "1"); setTimeout(() => process.exit(0), 50); }); writeFileSync(process.env.DIR + "/ready", "1"); setInterval(() => {}, 1000);`);
    const { sup } = supervise(file, { env: { PATH: process.env.PATH ?? "", DIR: dir }, ready: async () => existsSync(join(dir, "ready")) });
    sup.start();
    expect(await until(() => sup.state() === "up")).toBe(true);
    const started = Date.now();
    await sup.stop(2_000);
    expect(readFileSync(join(dir, "term"), "utf8")).toBe("1");
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(sup.state()).toBe("stopped");
    await sleep(150);
    expect(sup.state()).toBe("stopped");
    expect(sup.pid).toBeUndefined();
  });

  it("SIGKILLs a child that ignores SIGTERM after the deadline", async () => {
    const { file, dir } = script(`import { writeFileSync } from "node:fs"; process.on("SIGTERM", () => {}); writeFileSync(process.env.DIR + "/ready", "1"); setInterval(() => {}, 1000);`);
    const { sup } = supervise(file, { env: { PATH: process.env.PATH ?? "", DIR: dir }, ready: async () => existsSync(join(dir, "ready")) });
    sup.start();
    expect(await until(() => sup.state() === "up")).toBe(true);
    const started = Date.now();
    await sup.stop(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(180);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(sup.state()).toBe("stopped");
  });

  it("the child gets only the environment it's given", async () => {
    const { file, dir } = script(`import { writeFileSync } from "node:fs"; writeFileSync(process.env.DIR + "/env", JSON.stringify(Object.keys(process.env).sort())); setInterval(() => {}, 1000);`);
    process.env.BULKHEAD_SUPERVISOR_LEAK = "nope";
    try {
      const { sup } = supervise(file, { env: { PATH: process.env.PATH ?? "", DIR: dir } });
      sup.start();
      expect(await until(() => { try { readFileSync(join(dir, "env")); return true; } catch { return false; } })).toBe(true);
      expect(JSON.parse(readFileSync(join(dir, "env"), "utf8"))).toEqual(["DIR", "PATH"]);
    } finally {
      delete process.env.BULKHEAD_SUPERVISOR_LEAK;
    }
  });

  it("a command that can't start is retried, and stop() still returns", async () => {
    const lines: string[] = [];
    const missing = new ChildSupervisor({ name: "missing", command: "/nonexistent/bin", args: [], env: {}, ready: async () => false, initialBackoffMs: 20, log: (l) => lines.push(l) });
    sups.push(missing);
    missing.start();
    expect(await until(() => lines.filter((l) => l.includes("failed to start")).length >= 2)).toBe(true);
    await missing.stop(100);
    expect(missing.state()).toBe("stopped");
  });
});
