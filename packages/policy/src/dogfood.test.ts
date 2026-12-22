import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { normalizeCompose } from "./compose.ts";
import { evaluateCompose } from "./evaluate.ts";
import { COMPOSE_INSTALL_URL, documentedException, QUICK_TRY_NOTE, QUICK_TRY_RULES, selfComponent } from "./exceptions.ts";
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

  it("the exception is documented, with its reason, only for a verified socket proxy, and exempts only RP-C002", () => {
    const proxy = project.services.find((s) => s.name === "socket-proxy");
    expect(selfComponent(proxy?.labels)).toBe("socket-proxy");
    const e = documentedException("RP-C002", "socket-proxy");
    expect(e?.reason).toMatch(/socket proxy/);
    expect(e?.exempt).toBe(true);
    expect(documentedException("RP-C002", null)).toBeNull();
    expect(documentedException("RP-C001", "socket-proxy")).toBeNull();
  });
});

describe("dogfood: the agent's compose.agent.yml", () => {
  const text = readFileSync(new URL("../../../compose.agent.yml", import.meta.url), "utf8");
  const raw = parse(text) as unknown;
  const project = normalizeCompose(raw, { project: "rampart-agent", env: {} });

  it("is one agent service: no ports (it dials out), a healthcheck, labelled as Rampart's agent", () => {
    expect(project.services.map((s) => s.name)).toEqual(["agent"]);
    const agent = project.services[0];
    expect(agent?.healthcheck).toBe("defined");
    expect(agent?.labels).toMatchObject({ "rampart.self": "true", "rampart.component": "agent" });
    expect(selfComponent(agent?.labels)).toBe("agent");
    // The name README's commands use (docker exec rampart-agent …), as with docker run.
    expect((raw as { services: { agent: Record<string, unknown> } }).services.agent.container_name).toBe("rampart-agent");
    expect((raw as { services: { agent: Record<string, unknown> } }).services.agent.ports).toBeUndefined();
    // Root only to read the socket's group (drop-privileges); RP-C008 judges the running user.
    expect(agent?.user).toBeNull();
  });

  it("carries no secret: the enrollment token is spent by a separate, removed container", () => {
    expect(text).not.toMatch(/RAMPART_ENROLL_TOKEN|rpa_/);
    expect(text).not.toMatch(/\$\{(?!RAMPART_AGENT_IMAGE:-)/);
  });

  it("uses the release's floating minor tag, like compose.yml", () => {
    const { version } = JSON.parse(readFileSync(new URL("../../../apps/agent/package.json", import.meta.url), "utf8")) as { version: string };
    const api = JSON.parse(readFileSync(new URL("../../../apps/api/package.json", import.meta.url), "utf8")) as { version: string };
    expect(version).toBe(api.version);
    const minor = version.split(".").slice(0, 2).join(".");
    expect(project.services[0]?.image).toBe(`docker.io/lo119/rampart-agent:${minor}`);
    expect(text).toContain(`docker.io/lo119/rampart-agent:${minor} enroll`);
  });

  it("passes every rule except the agent's docker.sock, exempt only for a verified agent", () => {
    const found = evaluateCompose(project).flatMap((s) => s.results.map((r) => ({ service: s.service, ruleId: r.ruleId })));
    expect(found).toEqual([{ service: "agent", ruleId: "RP-C002" }]);
    expect(documentedException("RP-C002", "agent")?.exempt).toBe(true);
    for (const id of ["RP-C001", "RP-C008", "RP-C009"]) expect(documentedException(id, "agent"), id).toBeNull();
  });
});

describe("dogfood: quick-try mode (docker run with the socket)", () => {
  it("notes each expected finding on the app, with a link to the compose install, without exempting it", () => {
    for (const ruleId of QUICK_TRY_RULES) {
      expect(RULES_BY_ID.get(ruleId), ruleId).toBeDefined();
      expect(documentedException(ruleId, "app", { directSocket: true })).toEqual({ reason: QUICK_TRY_NOTE, link: COMPOSE_INSTALL_URL, exempt: false });
    }
    expect(QUICK_TRY_NOTE).toBe("Quick-try mode: fine for testing. For real servers, use the compose install.");
  });

  it("is pinned to exactly the five rules scripts/dogfood-check.mjs expects", () => {
    expect([...QUICK_TRY_RULES]).toEqual(["RP-C002", "RP-C009", "RP-C010", "RP-C012", "RP-C018"]);
  });

  it("notes nothing else, and nothing when the app doesn't mount the socket", () => {
    expect(documentedException("RP-C008", "app", { directSocket: true })).toBeNull();
    expect(documentedException("RP-C009", "app")).toBeNull();
    expect(documentedException("RP-C002", null, { directSocket: true })).toBeNull();
    expect(documentedException("RP-C009", "socket-proxy", { directSocket: true })).toBeNull();
  });
});

describe("docs: the install blocks people paste are the ones that are tested", () => {
  const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  const compose = read("compose.yml");
  const { version } = JSON.parse(read("apps/api/package.json")) as { version: string };
  const minor = version.split(".").slice(0, 2).join(".");
  const quickTry = `docker run -d --name rampart --restart=always -p 9443:9443 -v /var/run/docker.sock:/var/run/docker.sock -v rampart_data:/data lo119/rampart:${minor}`;

  for (const doc of ["README.md", "DOCKERHUB.md"]) {
    it(`${doc}: the compose block is compose.yml, byte for byte`, () => {
      const text = read(doc);
      const section = text.slice(text.indexOf("Install with Docker Compose (recommended)"));
      const block = /```yaml\n([\s\S]*?)```/.exec(section)?.[1];
      expect(block).toBe(compose);
    });
    it(`${doc}: the quick-try command (scripts/dogfood.sh runs it) and the download pin this version`, () => {
      const text = read(doc);
      expect(text).toContain(quickTry);
      expect(text).toContain(`https://raw.githubusercontent.com/Abdoul54/rampart/v${version}/compose.yml`);
      expect(text).not.toMatch(/DOCKER_GID=|RAMPART_URL=/);
    });
  }
});
