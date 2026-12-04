import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { normalizeCompose } from "./compose.ts";
import { evaluateCompose } from "./evaluate.ts";
import { COMPOSE_INSTALL_URL, documentedException, QUICK_TRY_NOTE, QUICK_TRY_RULES } from "./exceptions.ts";
import { RULES_BY_ID } from "./rules.ts";

/**
 * CLAUDE.md rule 7: Rampart must pass its own default policy, apart from the
 * documented socket-access exception. Anything else in this list fails.
 */
const ALLOWED = [{ service: "socket-proxy", ruleId: "RP-C002" }];

describe("dogfood: the recommended compose.yml", () => {
  const raw = parse(readFileSync(new URL("../../../compose.yml", import.meta.url), "utf8")) as unknown;
  const project = normalizeCompose(raw, { project: "rampart", env: {} });

  it("has the two services, with healthchecks explicit so no check is skipped for an unknown image", () => {
    expect(project.services.map((s) => s.name)).toEqual(["rampart", "socket-proxy"]);
    for (const s of project.services) {
      expect(s.healthcheck, s.name).toBe("defined");
      expect(s.labels["rampart.self"], s.name).toBe("true");
    }
    // Rampart never needs root here (no socket). The proxy starts as root only to read
    // the socket's group and drops before HAProxy runs: RP-C008 judges it at runtime,
    // from the user its main process runs as (scripts/dogfood.sh checks it).
    expect(project.services[0]?.user).toBe("1000:1000");
    expect(project.services[1]?.user).toBeNull();
  });

  it("needs no environment variable (no DOCKER_GID)", () => {
    expect(readFileSync(new URL("../../../compose.yml", import.meta.url), "utf8")).not.toMatch(/\$\{(?!RAMPART_IMAGE:-|RAMPART_PROXY_IMAGE:-)/);
  });

  it("resolves both images to the release's floating minor tag (no latest), overridable for local builds", () => {
    // The tag release.yml moves on each patch release and weekly rebuild: the
    // major.minor of the version being released, so a version bump can't leave it behind.
    const { version } = JSON.parse(readFileSync(new URL("../../../apps/api/package.json", import.meta.url), "utf8")) as { version: string };
    const minor = version.split(".").slice(0, 2).join(".");
    expect(minor).toMatch(/^\d+\.\d+$/);
    // Docker Hub is the primary address (GHCR is an identical mirror, documented in compose.yml).
    expect(project.services.map((s) => s.image)).toEqual([`docker.io/lo119/rampart:${minor}`, `docker.io/lo119/rampart-socket-proxy:${minor}`]);
    const local = normalizeCompose(raw, {
      project: "rampart",
      env: { RAMPART_IMAGE: "rampart:dev", RAMPART_PROXY_IMAGE: "rampart-socket-proxy:dev" },
    });
    expect(local.services.map((s) => s.image)).toEqual(["rampart:dev", "rampart-socket-proxy:dev"]);
  });

  it("passes every rule except the documented docker.sock exception", () => {
    const found = evaluateCompose(project).flatMap((s) => s.results.map((r) => ({ service: s.service, ruleId: r.ruleId, detail: r.detail })));
    expect(found.map(({ service, ruleId }) => ({ service, ruleId }))).toEqual(ALLOWED);
  });

  it("the exception is documented, with its reason, on Rampart's own containers only", () => {
    const proxy = project.services.find((s) => s.name === "socket-proxy");
    expect(documentedException("RP-C002", proxy?.labels)?.reason).toMatch(/socket proxy/);
    expect(documentedException("RP-C002", { "rampart.self": "true", "rampart.component": "socket-proxy" })?.reason).toMatch(/socket proxy/);
    expect(documentedException("RP-C002", {})).toBeNull();
    expect(documentedException("RP-C001", proxy?.labels)).toBeNull();
  });
});

describe("dogfood: quick-try mode (docker run with the socket)", () => {
  const app = { "rampart.self": "true", "rampart.component": "app" };

  it("notes each expected finding on the app, with a link to the compose install", () => {
    for (const ruleId of QUICK_TRY_RULES) {
      expect(RULES_BY_ID.get(ruleId), ruleId).toBeDefined();
      expect(documentedException(ruleId, app, { directSocket: true })).toEqual({ reason: QUICK_TRY_NOTE, link: COMPOSE_INSTALL_URL });
    }
    expect(QUICK_TRY_NOTE).toBe("Quick-try mode: fine for testing. For real servers, use the compose install.");
  });

  it("notes nothing else, and nothing when the app doesn't mount the socket", () => {
    expect(documentedException("RP-C008", app, { directSocket: true })).toBeNull();
    expect(documentedException("RP-C009", app)).toBeNull();
    expect(documentedException("RP-C002", { ...app, "rampart.self": "false" }, { directSocket: true })).toBeNull();
    expect(documentedException("RP-C009", { "rampart.self": "true", "rampart.component": "socket-proxy" }, { directSocket: true })).toBeNull();
  });
});
