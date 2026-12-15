import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { checkRequest, FULL_MODE_SECTIONS, NEVER_SECTIONS, normalizePath, type RequestFacts } from "./allowlist.ts";

const req = (method: string, target: string, upgrade = false): RequestFacts => ({ method, target, upgrade });
const allowed = (facts: RequestFacts, mode: "full" | "read-only" = "full") => checkRequest(facts, mode).allowed;

describe("normalizePath", () => {
  it("decodes and drops the query string and a trailing slash", () => {
    expect(normalizePath("/v1.47/containers/json?all=1")).toBe("/v1.47/containers/json");
    expect(normalizePath("/images/registry%3A5000/app/json")).toBe("/images/registry:5000/app/json");
    expect(normalizePath("/containers/json/")).toBe("/containers/json");
  });

  it.each([
    ["dot-dot", "/v1.47/containers/../secrets"],
    ["encoded dot-dot", "/v1.47/containers/%2e%2e/secrets"],
    ["dot", "/v1.47/./secrets"],
    ["empty segment", "/v1.47//secrets"],
    ["encoded slash", "/v1.47/containers%2F..%2Fsecrets"],
    ["backslash", "/v1.47/containers/a%5Cb/json"],
    ["control character", "/v1.47/containers/a%0Ab/json"],
    ["bad escape", "/v1.47/containers/%zz/json"],
    ["relative", "containers/json"],
    ["fragment", "/containers/json#x"],
  ])("refuses a %s", (_, target) => {
    expect(normalizePath(target)).toBeNull();
    expect(checkRequest(req("GET", target), "full")).toMatchObject({ allowed: false, reason: "malformed path" });
  });
});

describe("full mode", () => {
  it.each([
    ["HEAD", "/_ping"],
    ["GET", "/v1.47/containers/json?all=1"],
    ["POST", "/v1.47/containers/create?name=web"],
    ["POST", "/v1.47/containers/abc/stop"],
    ["DELETE", "/v1.47/containers/abc?force=1"],
    ["POST", "/v1.47/exec/abc/start"],
    ["POST", "/v1.47/images/create?fromImage=nginx&tag=1"],
    ["GET", "/v1.47/images/ghcr.io/org/app:1/get"],
    ["POST", "/v1.47/images/prune"],
    ["POST", "/v1.47/networks/create"],
    ["DELETE", "/v1.47/volumes/data"],
    ["GET", "/v1.47/events?filters=%7B%7D"],
    ["GET", "/v1.47/system/df"],
    ["GET", "/v1.47/distribution/nginx/json"],
    ["GET", "/version"],
  ])("relays %s %s", (method, target) => {
    expect(allowed(req(method, target))).toBe(true);
  });

  it("relays exec and attach takeovers, and marks them as writes", () => {
    expect(checkRequest(req("POST", "/v1.47/exec/abc/start", true), "full")).toMatchObject({ allowed: true, write: true });
    expect(checkRequest(req("POST", "/v1.47/containers/abc/attach?stream=1", true), "full")).toMatchObject({ allowed: true, write: true });
  });

  it("marks GET and HEAD as reads and everything else as writes", () => {
    expect(checkRequest(req("GET", "/containers/json"), "full")).toMatchObject({ write: false, section: "containers" });
    expect(checkRequest(req("POST", "/containers/abc/start"), "full")).toMatchObject({ write: true });
  });

  it.each(NEVER_SECTIONS.map((s) => [s]))("never relays /%s, whatever the method", (section) => {
    for (const method of ["GET", "POST", "DELETE"]) {
      expect(checkRequest(req(method, `/v1.47/${section}`), "full")).toMatchObject({ allowed: false, reason: `/${section} is never relayed` });
      expect(allowed(req(method, `/${section}/x/y`))).toBe(false);
    }
  });

  it.each([
    ["an unknown section", "GET", "/v1.47/whatever"],
    ["a lookalike section", "GET", "/v1.47/containersx/json"],
    ["an upper-case section", "GET", "/v1.47/SECRETS"],
    ["the version alone", "GET", "/v1.47"],
    ["the root", "GET", "/"],
    ["an unsupported method", "PATCH", "/v1.47/containers/abc/update"],
    ["CONNECT", "CONNECT", "/v1.47/containers/json"],
  ])("refuses %s", (_, method, target) => {
    expect(allowed(req(method, target))).toBe(false);
  });
});

describe("read-only mode", () => {
  it.each([
    ["HEAD", "/_ping"],
    ["GET", "/_ping"],
    ["GET", "/v1.47/version"],
    ["GET", "/v1.47/info"],
    ["GET", "/v1.47/events?since=1"],
    ["GET", "/v1.47/system/df"],
    ["GET", "/v1.47/containers/json?all=1"],
    ["GET", "/v1.47/containers/abc/json"],
    ["GET", "/v1.47/containers/abc/logs?follow=1&stdout=1"],
    ["GET", "/v1.47/containers/abc/stats?stream=0"],
    ["GET", "/v1.47/containers/abc/top"],
    ["GET", "/v1.47/images/json"],
    ["GET", "/v1.47/images/sha256:abc/json"],
    ["GET", "/v1.47/images/ghcr.io/org/app:1/history"],
    ["GET", "/v1.47/images/ghcr.io/org/app:1/get"],
    ["GET", "/v1.47/images/get?names=a"],
    ["GET", "/v1.47/networks"],
    ["GET", "/v1.47/networks/bridge"],
    ["GET", "/v1.47/volumes"],
    ["GET", "/v1.47/volumes/data"],
  ])("relays %s %s", (method, target) => {
    expect(checkRequest(req(method, target), "read-only")).toMatchObject({ allowed: true, write: false });
  });

  it.each([
    ["create", "POST", "/v1.47/containers/create"],
    ["start", "POST", "/v1.47/containers/abc/start"],
    ["stop", "POST", "/v1.47/containers/abc/stop"],
    ["restart", "POST", "/v1.47/containers/abc/restart"],
    ["kill", "POST", "/v1.47/containers/abc/kill"],
    ["remove", "DELETE", "/v1.47/containers/abc"],
    ["exec create", "POST", "/v1.47/containers/abc/exec"],
    ["exec start", "POST", "/v1.47/exec/abc/start"],
    ["exec inspect", "GET", "/v1.47/exec/abc/json"],
    ["attach", "POST", "/v1.47/containers/abc/attach"],
    ["attach over WebSocket", "GET", "/v1.47/containers/abc/attach/ws"],
    ["container file download", "GET", "/v1.47/containers/abc/archive?path=/etc"],
    ["container export", "GET", "/v1.47/containers/abc/export"],
    ["pull", "POST", "/v1.47/images/create?fromImage=nginx"],
    ["image search", "GET", "/v1.47/images/search?term=x"],
    ["image prune", "POST", "/v1.47/images/prune"],
    ["image remove", "DELETE", "/v1.47/images/nginx"],
    ["volume remove", "DELETE", "/v1.47/volumes/data"],
    ["network create", "POST", "/v1.47/networks/create"],
    ["registry lookup", "GET", "/v1.47/distribution/nginx/json"],
  ])("refuses %s", (_, method, target) => {
    expect(checkRequest(req(method, target), "read-only")).toMatchObject({ allowed: false, readOnly: true });
  });

  it("marks only mode refusals as read-only, so Rampart can say why", () => {
    expect(checkRequest(req("POST", "/v1.47/containers/abc/stop"), "read-only")).toMatchObject({ readOnly: true });
    expect(checkRequest(req("POST", "/v1.47/build"), "read-only")).not.toHaveProperty("readOnly");
    expect(checkRequest(req("GET", "/v1.47/plugins"), "read-only")).not.toHaveProperty("readOnly");
    expect(checkRequest(req("GET", "/v1.47/containers/%2e%2e/x"), "read-only")).not.toHaveProperty("readOnly");
    expect(checkRequest(req("POST", "/v1.47/containers/abc/stop"), "full")).not.toHaveProperty("readOnly");
  });

  it("refuses a read route that asks to take over the connection", () => {
    expect(checkRequest(req("GET", "/v1.47/containers/abc/logs", true), "read-only")).toMatchObject({
      allowed: false,
      reason: "the agent is read-only",
      readOnly: true,
    });
  });
});

describe("matches Rampart's socket proxy (compose.yml)", () => {
  const compose = parse(readFileSync(join(import.meta.dirname, "../../../compose.yml"), "utf8")) as {
    services: { "socket-proxy": { environment: Record<string, number> } };
  };
  const env = compose.services["socket-proxy"].environment;
  const sections = (value: number) =>
    Object.entries(env)
      .filter(([key, v]) => v === value && key !== "POST")
      .map(([key]) => key.toLowerCase())
      .sort();

  it("relays exactly the sections the proxy allows (plus _ping, on by default there)", () => {
    expect(FULL_MODE_SECTIONS.filter((s) => s !== "_ping").sort()).toEqual(sections(1));
  });

  it("never relays a section the proxy refuses", () => {
    for (const section of sections(0)) expect(NEVER_SECTIONS).toContain(section);
  });

  it("allows every method, like the proxy's POST=1", () => {
    expect(env.POST).toBe(1);
  });
});
