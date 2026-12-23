import { createServer, get, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "./context.ts";
import { onError } from "./errors.ts";
import { proxyToNext } from "./next-proxy.ts";
import { serverErrors } from "./server-errors.ts";
import type { ChildState } from "./supervisor.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()?.();
});

const listen = (server: Server | ReturnType<typeof serve>) =>
  new Promise<number>((resolve) => {
    const s = server as Server;
    const ready = () => resolve((s.address() as AddressInfo).port);
    if (s.listening) ready();
    else s.once("listening", ready);
  });
const close = (server: Server | ReturnType<typeof serve>) => () =>
  new Promise<void>((resolve) => {
    (server as Server).closeAllConnections?.();
    server.close(() => resolve());
  });

/** A Next stand-in that streams a page slowly (like an RSC stream) until told to stop. */
async function upstream(opts: { failMidway?: boolean } = {}) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.write("<html>first chunk");
    if (opts.failMidway) {
      setTimeout(() => res.socket?.destroy(), 50);
      return;
    }
    const timer = setInterval(() => res.write("<p>more</p>"), 20);
    res.on("close", () => clearInterval(timer));
  });
  server.listen(0, "127.0.0.1");
  closers.push(close(server));
  return `http://127.0.0.1:${await listen(server)}`;
}

async function front(target: string, ui?: { state: () => ChildState }) {
  const app = new Hono<AppEnv>();
  app.onError(onError);
  app.use(serverErrors());
  app.all("*", proxyToNext(target, ui));
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  closers.push(close(server));
  return listen(server);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("proxy to Next", () => {
  it("passes redirects through to the browser instead of following them", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/") {
        res.writeHead(307, { location: "/env/abc" });
        res.end();
      } else {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`page ${req.url}`);
      }
    });
    server.listen(0, "127.0.0.1");
    closers.push(close(server));
    const port = await front(`http://127.0.0.1:${await listen(server)}`);
    const res = await fetch(`http://127.0.0.1:${port}/`, { redirect: "manual" });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("/env/abc");
  });

  it("a client that disconnects mid-response is not logged as an error", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const port = await front(await upstream());
    await new Promise<void>((resolve, reject) => {
      const req = get(`http://127.0.0.1:${port}/env/x`, (res) => {
        res.once("data", () => {
          // The browser navigates away while the page is still streaming.
          req.destroy();
          resolve();
        });
      });
      req.on("error", (e) => (e.message.includes("socket hang up") ? undefined : reject(e)));
    });
    await sleep(300);
    expect(errors).not.toHaveBeenCalled();
  });

  it("an upstream that fails while the client is still there is still reported", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const port = await front(await upstream({ failMidway: true }));
    await new Promise<void>((resolve) => {
      const req = get(`http://127.0.0.1:${port}/env/x`, (res) => {
        res.resume();
        res.on("close", () => resolve());
        res.on("error", () => resolve());
      });
      req.on("error", () => resolve());
    });
    await sleep(100);
    expect(errors).toHaveBeenCalled();
  });

  it("answers 503 with Retry-After while the UI server starts or restarts, and that's no error to log", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const state of ["starting", "restarting"] as const) {
      const port = await front("http://127.0.0.1:1", { state: () => state });
      const res = await fetch(`http://127.0.0.1:${port}/env/x`);
      expect(res.status, state).toBe(503);
      expect(Number(res.headers.get("retry-after")), state).toBeGreaterThan(0);
      expect(await res.text(), state).toMatch(/starting/i);
    }
    expect(errors).not.toHaveBeenCalled();
  });

  it("goes by the UI server's answer once there is one, whatever the supervisor has seen so far", async () => {
    const server = createServer((_req, res) => res.end("a page"));
    server.listen(0, "127.0.0.1");
    closers.push(close(server));
    const port = await front(`http://127.0.0.1:${await listen(server)}`, { state: () => "starting" });
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("a page");
  });

  it("a UI server that should be up and doesn't answer is still a logged 500", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const port = await front("http://127.0.0.1:1", { state: () => "up" });
    const res = await fetch(`http://127.0.0.1:${port}/env/x`);
    expect(res.status).toBe(500);
    expect(res.headers.has("retry-after")).toBe(false);
    expect(errors).toHaveBeenCalledOnce();
  });
});
