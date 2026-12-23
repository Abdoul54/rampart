import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "./api/errors";
import { connection, guardedFetch, reachable, wasNotSent } from "./connection";

afterEach(() => {
  connection.set("online");
  vi.unstubAllGlobals();
});

describe("requests during an outage", () => {
  it("are refused without being sent", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    connection.set("reconnecting");
    const error = await guardedFetch("/api/environments").catch((e: unknown) => e);
    expect(fetch).not.toHaveBeenCalled();
    expect(wasNotSent(error)).toBe(true);
  });

  it("remember that something the user did wasn't sent, until it's back", async () => {
    const heard = vi.fn();
    const stop = connection.subscribe(heard);
    connection.set("reconnecting");
    await guardedFetch("/api/environments").catch(() => {});
    expect(connection.hasUnsent()).toBe(false); // only a page reading data
    heard.mockClear();
    await guardedFetch("/api/environments/e/posture/evaluate", { method: "POST" }).catch(() => {});
    expect(connection.hasUnsent()).toBe(true);
    expect(heard).toHaveBeenCalledOnce();
    connection.set("online");
    expect(connection.hasUnsent()).toBe(false);
    stop();
  });

  it("other failures aren't the outage's", () => {
    expect(wasNotSent(new ApiRequestError(409, "conflict", "The container isn't running"))).toBe(false);
    expect(wasNotSent(new ApiRequestError(503, "docker_unavailable", "Docker is unreachable"))).toBe(false);
    expect(wasNotSent(new TypeError("Failed to fetch"))).toBe(false);
  });
});

describe("asking the API whether it's up", () => {
  it("takes its health check's word, and no answer for down", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
    expect(await reachable()).toBe(true);
    // Behind a proxy an outage is an error page.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Bad gateway", { status: 502 })));
    expect(await reachable()).toBe(false);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    expect(await reachable()).toBe(false);
  });

  it("asks even while reconnecting", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    connection.set("reconnecting");
    expect(await reachable()).toBe(true);
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/health");
  });
});
