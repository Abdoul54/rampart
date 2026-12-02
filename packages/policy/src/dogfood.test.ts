import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { normalizeCompose } from "./compose.ts";
import { evaluateCompose } from "./evaluate.ts";
import { documentedException } from "./exceptions.ts";

/**
 * CLAUDE.md rule 7: Bulkhead must pass its own default policy, apart from the
 * documented socket-access exception. Anything else in this list fails.
 */
const ALLOWED = [{ service: "socket-proxy", ruleId: "BH-C002" }];

describe("dogfood: the recommended compose.yml", () => {
  const raw = parse(readFileSync(new URL("../../../compose.yml", import.meta.url), "utf8")) as unknown;
  const project = normalizeCompose(raw, { project: "bulkhead", env: { DOCKER_GID: "999" } });

  it("has the two services, with user and healthcheck explicit so no check is skipped for an unknown image", () => {
    expect(project.services.map((s) => s.name)).toEqual(["bulkhead", "socket-proxy"]);
    for (const s of project.services) {
      expect(s.user, s.name).not.toBeNull();
      expect(s.healthcheck, s.name).toBe("defined");
      expect(s.labels["bulkhead.self"], s.name).toBe("true");
    }
  });

  it("passes every rule except the documented docker.sock exception", () => {
    const found = evaluateCompose(project).flatMap((s) => s.results.map((r) => ({ service: s.service, ruleId: r.ruleId, detail: r.detail })));
    expect(found.map(({ service, ruleId }) => ({ service, ruleId }))).toEqual(ALLOWED);
  });

  it("the exception is documented, with its reason, on Bulkhead's own containers only", () => {
    const proxy = project.services.find((s) => s.name === "socket-proxy");
    expect(documentedException("BH-C002", proxy?.labels)).toMatch(/socket proxy/);
    expect(documentedException("BH-C002", {})).toBeNull();
    expect(documentedException("BH-C001", proxy?.labels)).toBeNull();
  });
});
