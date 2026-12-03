import { describe, expect, it } from "vitest";
import { FAKE_TOKEN, FIXTURE_INPUT as INPUT, fixture, parsedFixture } from "../../test/trivy-fixtures.ts";
import { parseTrivyReport, ReportParseError } from "./report.ts";

describe("parseTrivyReport", () => {
  it("reads vulnerabilities from an old alpine image, with the OS as target and fix versions", () => {
    const r = parsedFixture("trivy-alpine-3.10.0");
    expect(r.os).toBe("alpine 3.10.0");
    expect(r.eosl).toBe(true);
    expect(r.secrets).toEqual([]);
    const counts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
    for (const v of r.vulnerabilities) counts[v.severity] += 1;
    expect(counts).toEqual({ critical: 3, high: 9, medium: 14, low: 4, unknown: 0 });
    expect(r.vulnerabilities.every((v) => v.fixedVersion !== null)).toBe(true);
    const critical = r.vulnerabilities.filter((v) => v.severity === "critical");
    expect(critical.map((v) => `${v.cveId} ${v.pkgName}`).sort()).toEqual(["CVE-2019-14697 musl", "CVE-2019-14697 musl-utils", "CVE-2021-36159 apk-tools"]);
    expect(critical.find((v) => v.pkgName === "apk-tools")).toMatchObject({ installedVersion: "2.10.4-r1", fixedVersion: "2.10.7-r0", target: "alpine 3.10.0" });
    // The temp path never leaks into stored rows.
    expect(JSON.stringify(r)).not.toContain("scan-AbC123");
  });

  it("keeps only where a secret is (path, layer, rule, title), never the matched text or the image env", () => {
    const raw = fixture("trivy-leaky");
    // The raw report does carry the token (Match, Code) and an env secret (ImageConfig).
    expect(raw).toContain(FAKE_TOKEN);
    const r = parseTrivyReport(raw, INPUT);
    expect(r.secrets).toEqual([
      {
        path: "/app/config.env",
        layerDiffId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        ruleId: "github-pat",
        category: "GitHub",
        title: "GitHub Personal Access Token",
        severity: "critical",
      },
    ]);
    const text = JSON.stringify(r);
    expect(text).not.toContain(FAKE_TOKEN);
    expect(text).not.toContain("GITHUB_TOKEN");
    expect(text).not.toContain("DB_PASSWORD");
    expect(text).not.toMatch(/"(Match|Code|Lines|ImageConfig|Env)"/);
  });

  it("drops unknown fields, bounds strings and dedupes identical rows", () => {
    const long = "x".repeat(5000);
    const vuln = { VulnerabilityID: "CVE-2024-0001", PkgName: "openssl", InstalledVersion: "1", FixedVersion: " ", Severity: "HIGH", Title: long, Description: "dropped", Extra: 1 };
    const raw = JSON.stringify({
      Metadata: { OS: { Family: "debian", Name: "12" } },
      Results: [
        { Target: `${INPUT} (debian 12)`, Class: "os-pkgs", Vulnerabilities: [vuln, vuln] },
        { Target: "usr/lib/app.jar", Class: "lang-pkgs", Vulnerabilities: [{ ...vuln, PkgName: "log4j", Severity: "weird", FixedVersion: "2.17.1" }] },
      ],
    });
    const r = parseTrivyReport(raw, INPUT);
    expect(r.vulnerabilities).toHaveLength(2);
    expect(r.vulnerabilities[0]).toEqual({
      cveId: "CVE-2024-0001",
      pkgName: "openssl",
      pkgPath: null,
      target: "debian 12",
      installedVersion: "1",
      fixedVersion: null,
      severity: "high",
      title: "x".repeat(500),
    });
    expect(r.vulnerabilities[1]).toMatchObject({ pkgName: "log4j", target: "/usr/lib/app.jar", severity: "unknown", fixedVersion: "2.17.1" });
  });

  it("handles an image without findings and rejects garbage", () => {
    expect(parseTrivyReport(JSON.stringify({ Metadata: {}, Results: null }), INPUT)).toMatchObject({ vulnerabilities: [], secrets: [], os: null });
    expect(() => parseTrivyReport("not json", INPUT)).toThrow(ReportParseError);
    expect(() => parseTrivyReport(JSON.stringify({ Results: [{ Vulnerabilities: [{}] }] }), INPUT)).toThrow(ReportParseError);
  });
});
