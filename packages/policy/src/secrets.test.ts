import { describe, expect, it } from "vitest";
import { evaluateImage } from "./evaluate.ts";
import { acceptanceCovers, secretRefs, uncoveredSecrets } from "./secrets.ts";
import type { ImageScanFacts } from "./types.ts";

const PAT = { ruleId: "github-pat", path: "/app/config.env", title: "GitHub Personal Access Token" };
const AWS = { ruleId: "aws-access-key-id", path: "/app/config.env", title: "AWS Access Key ID" };
const ref = ({ ruleId, path }: { ruleId: string; path: string }) => ({ ruleId, path });
const facts = (secrets: ImageScanFacts["secrets"]): ImageScanFacts => ({ criticalFixable: [], criticalUnfixed: [], highFixable: [], secrets });

describe("accepted secrets", () => {
  it("RP-I004 says which secrets it found, by rule id and path, each once; the other image rules don't", () => {
    const results = evaluateImage({ ...facts([PAT, PAT, AWS]), criticalFixable: ["CVE-2024-1"] });
    expect(results.find((r) => r.ruleId === "RP-I004")?.secrets).toEqual([ref(PAT), ref(AWS)]);
    expect(results.find((r) => r.ruleId === "RP-I001")).not.toHaveProperty("secrets");
  });

  it("never carries anything but the rule id and the path", () => {
    expect(Object.keys(secretRefs([{ ...PAT, match: "ghp_x" } as typeof PAT])[0] ?? {}).sort()).toEqual(["path", "ruleId"]);
  });

  it("a different file or a different rule is another secret", () => {
    expect(uncoveredSecrets([ref(PAT)], [ref(PAT)])).toEqual([]);
    expect(uncoveredSecrets([ref(AWS)], [ref(PAT)])).toEqual([ref(AWS)]);
    const moved = { ...ref(PAT), path: "/srv/config.env" };
    expect(uncoveredSecrets([ref(PAT), moved], [ref(PAT)])).toEqual([moved]);
    expect(uncoveredSecrets([], [ref(PAT)])).toEqual([]);
  });

  it("an acceptance covers the secrets it was given for, or fewer, never another one", () => {
    const acceptance = { acceptedSecrets: [ref(PAT), ref(AWS)], detail: "2 secrets" };
    expect(acceptanceCovers(acceptance, { secrets: [ref(PAT)], detail: "1 secret" })).toBe(true);
    expect(acceptanceCovers(acceptance, { secrets: [ref(PAT), { ruleId: "private-key", path: "/id_rsa" }], detail: "2 secrets" })).toBe(false);
  });

  it("one from before 0.8.1 (no secrets recorded) covers the evidence it was last seen with, nothing else", () => {
    const old = { acceptedSecrets: null, detail: "1 secret: GitHub Personal Access Token in /app/config.env" };
    expect(acceptanceCovers(old, { secrets: [ref(PAT)], detail: old.detail })).toBe(true);
    expect(acceptanceCovers(old, { secrets: [ref(AWS)], detail: "1 secret: AWS Access Key ID in /app/config.env" })).toBe(false);
  });

  it("rules without secrets are covered whatever their evidence", () => {
    expect(acceptanceCovers({ acceptedSecrets: null, detail: "a" }, { detail: "b" })).toBe(true);
  });
});
