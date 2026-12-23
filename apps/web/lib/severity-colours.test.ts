import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/*
 * CLAUDE.md, "UI design": the severity colours only ever mean the severity of
 * a finding or a CVE. A failure or a warning has its own colours (error,
 * warning) and always an icon and words (ErrorText, WarningText).
 */
const WEB = join(import.meta.dirname, "..");
const UI = join(WEB, "../../packages/ui/src");

/** Files that show severities: findings, CVEs, scores split by severity. */
const SHOWS_SEVERITY = [
  "lib/posture.ts",
  "lib/vulnerabilities.ts",
  "components/posture/parts.tsx",
  "components/shell/the-line.tsx",
  "components/shell/sidebar-nav.tsx",
  "components/dashboard/fleet-view.tsx",
  "components/dashboard/trend-charts.tsx",
  "components/environments/overview.tsx",
  "components/vulnerabilities/image-cve-summary.tsx",
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "node_modules" || e.name.startsWith(".next")) return [];
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.tsx?$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [path] : [];
  });
}

const lines = (dirs: string[], pattern: RegExp, except: string[] = []) =>
  dirs.flatMap(sources).flatMap((file) => {
    const name = relative(WEB, file);
    if (except.includes(name)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line, i) => (pattern.test(line) ? [`${name}:${i + 1}`] : []));
  });

describe("severity colours", () => {
  it("only colour severities", () => {
    expect(lines([join(WEB, "components"), join(WEB, "app"), join(WEB, "lib"), UI], /-severity-(critical|high|medium|low)\b/, SHOWS_SEVERITY)).toEqual([]);
  });

  it("the list of files that show them is current", () => {
    for (const file of SHOWS_SEVERITY) expect(readFileSync(join(WEB, file), "utf8"), file).toMatch(/severity-(critical|high|medium|low)/);
  });
});

describe("the destructive colour", () => {
  it("is for destructive actions: a failure in the app is ErrorText", () => {
    expect(lines([join(WEB, "components"), join(WEB, "app")], /\btext-destructive\b/)).toEqual([]);
  });
});

/** Files that put their own icon next to the colour. Everything else uses ErrorText or WarningText. */
const OWN_ICON = ["components/vulnerabilities/parts.tsx", "components/dashboard/trend-arrow.tsx", "components/shell/activity-island.tsx", "components/audit/entry-row.tsx"];

describe("the error and warning colours", () => {
  it("never colour text without an icon", () => {
    expect(lines([join(WEB, "components"), join(WEB, "app")], /\btext-(error|warning)\b/, OWN_ICON)).toEqual([]);
  });
});
