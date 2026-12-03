import { describe, expect, it } from "vitest";
import { evaluateContainer, evaluateImage } from "./evaluate.ts";
import { RULES } from "./rules.ts";
import { environmentScore, scoreFindings } from "./score.ts";
import type { ImageScanFacts } from "./types.ts";

const CLEAN: ImageScanFacts = { criticalFixable: [], criticalUnfixed: [], highFixable: [], secrets: [] };
const facts = (patch: Partial<ImageScanFacts>): ImageScanFacts => ({ ...CLEAN, ...patch });
const ids = (f: ImageScanFacts) => evaluateImage(f).map((r) => r.ruleId);
const hit = (id: string, f: ImageScanFacts) => evaluateImage(f).find((r) => r.ruleId === id) ?? null;

describe("image rules (BH-I…)", () => {
  it("a clean scan passes every image rule", () => {
    expect(evaluateImage(CLEAN)).toEqual([]);
  });

  it("image rules never run as container or compose checks", () => {
    for (const r of RULES.filter((r) => r.checkImage)) {
      expect(r.checkContainer).toBeUndefined();
      expect(r.checkCompose).toBeUndefined();
    }
    // A container's inspect alone never yields BH-I findings.
    expect(evaluateContainer({ Id: "x", Name: "/x", Config: {}, HostConfig: {} }).some((r) => r.ruleId.startsWith("BH-I"))).toBe(false);
  });

  it("BH-I001: critical with a fix is high", () => {
    const r = hit("BH-I001", facts({ criticalFixable: ["CVE-2021-36159", "CVE-2019-14697"] }));
    expect(r).toMatchObject({ severity: "high" });
    expect(r?.detail).toBe("2 critical: CVE-2021-36159, CVE-2019-14697");
    expect(hit("BH-I001", facts({ criticalUnfixed: ["CVE-2024-1"] }))).toBeNull();
  });

  it("BH-I002: critical without a fix is medium", () => {
    expect(hit("BH-I002", facts({ criticalUnfixed: ["CVE-2024-0001"] }))).toMatchObject({ severity: "medium" });
    expect(hit("BH-I002", facts({ criticalFixable: ["CVE-2024-0001"] }))).toBeNull();
  });

  it("BH-I003: high with a fix is medium", () => {
    expect(hit("BH-I003", facts({ highFixable: ["CVE-2024-0002"] }))).toMatchObject({ severity: "medium" });
    expect(hit("BH-I003", CLEAN)).toBeNull();
  });

  it("BH-I004: a secret in the image is critical, and the detail names only the rule and path", () => {
    const r = hit("BH-I004", facts({ secrets: [{ path: "/app/config.env", title: "GitHub Personal Access Token" }] }));
    expect(r).toMatchObject({ severity: "critical", detail: "1 secret: GitHub Personal Access Token in /app/config.env" });
    expect(hit("BH-I004", CLEAN)).toBeNull();
  });

  it("long lists are sampled", () => {
    const many = Array.from({ length: 7 }, (_, i) => `CVE-2024-000${i}`);
    expect(hit("BH-I003", facts({ highFixable: many }))?.detail).toBe("7 high: CVE-2024-0000, CVE-2024-0001, CVE-2024-0002 +4 more");
  });

  it("all four together feed the score like any finding", () => {
    const all = facts({ criticalFixable: ["CVE-1"], criticalUnfixed: ["CVE-2"], highFixable: ["CVE-3"], secrets: [{ path: "/k", title: "Key" }] });
    expect(ids(all)).toEqual(["BH-I001", "BH-I002", "BH-I003", "BH-I004"]);
    // critical 25 + high 10 + medium 4 + medium 4
    const score = scoreFindings(evaluateImage(all).map((r) => r.severity));
    expect(score).toMatchObject({ score: 57, grade: "F" });
    // A secret in the image is critical: the environment grade is capped at D.
    const env = environmentScore([["critical"], [], [], []]);
    expect(env.cappedByCritical).toBe(true);
  });
});
