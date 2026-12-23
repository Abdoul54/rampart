import { PAGE_USER } from "@rampart/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guardedFetch } from "./connection";
import { claimPage, watchOtherTabs } from "./page-user";
import { wsUrl } from "./ws";

const settled = (p: Promise<unknown>) => Promise.race([p.then(() => "answered", () => "failed"), new Promise((r) => setTimeout(() => r("waiting"), 20))]);
const refused = () => new Response(JSON.stringify({ error: { code: "session_changed", message: "Someone else signed in" } }), { status: 409 });

let replace: ReturnType<typeof vi.fn>;
let release: (() => void) | undefined;
beforeEach(() => {
  replace = vi.fn();
  vi.stubGlobal("window", { location: { protocol: "https:", hostname: "r.test", host: "r.test", replace }, removeEventListener: vi.fn() });
  vi.stubGlobal("document", { removeEventListener: vi.fn() });
});
afterEach(() => {
  release?.();
  release = undefined;
  vi.unstubAllGlobals();
});

describe("a page says who it was loaded for", () => {
  it("with every request, keeping the request's own headers", async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    release = claimPage("olga");
    await guardedFetch("/api/environments", { method: "POST", headers: { "content-type": "application/json" } });
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get(PAGE_USER.header)).toBe("olga");
    expect(headers.get("content-type")).toBe("application/json");
  });

  it("with every stream", () => {
    release = claimPage("olga");
    expect(new URL(wsUrl("/ws/environments/e/containers/c/exec", { shell: "sh" })).searchParams.get(PAGE_USER.param)).toBe("olga");
  });

  it("not on the login page, before or after someone was signed in", async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    claimPage("olga")();
    await guardedFetch("/api/auth/sign-in/email", { method: "POST" });
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).has(PAGE_USER.header)).toBe(false);
    expect(new URL(wsUrl("/ws/presence")).search).toBe("");
  });
});

describe("when someone else has signed in", () => {
  it("a refused request reloads the page, and nothing reports an error meanwhile", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => refused()));
    release = claimPage("olga");
    expect(await settled(guardedFetch("/api/environments"))).toBe("waiting");
    expect(replace).toHaveBeenCalledExactlyOnceWith("/login");
  });

  it("any other conflict is answered as usual", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify({ error: { code: "conflict", message: "It isn't running" } }), { status: 409 })));
    release = claimPage("olga");
    const res = await guardedFetch("/api/environments");
    expect(await res.json()).toMatchObject({ error: { code: "conflict" } });
    expect(replace).not.toHaveBeenCalled();
  });

  it("the other tabs leave as soon as that person's page loads, and only then", async () => {
    release = claimPage("olga");
    const stop = watchOtherTabs("olga");
    const other = new BroadcastChannel("rampart:signed-in");
    other.postMessage("olga");
    await new Promise((r) => setTimeout(r, 50));
    expect(replace).not.toHaveBeenCalled();
    other.postMessage("admin");
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/login"));
    other.close();
    stop();
  });

  it("a page that loads tells the others who it is for", async () => {
    const heard = vi.fn();
    const other = new BroadcastChannel("rampart:signed-in");
    other.onmessage = (e) => heard((e as MessageEvent).data);
    const stop = watchOtherTabs("admin");
    await vi.waitFor(() => expect(heard).toHaveBeenCalledWith("admin"));
    other.close();
    stop();
  });
});
