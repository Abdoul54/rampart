import type { VulnSeverity } from "@bulkhead/shared";
import { z } from "zod";

/*
 * Trivy's JSON report, reduced to an allowlist. Everything not named here is
 * dropped while parsing, notably for secrets `Match` and `Code` (the matched
 * text and the lines around it) and `Metadata.ImageConfig` (the image's env,
 * which can hold secrets). Nothing from the raw report is stored or logged.
 */

const SEVERITY_MAP: Record<string, VulnSeverity> = {
  CRITICAL: "critical",
  HIGH: "high",
  MEDIUM: "medium",
  LOW: "low",
  UNKNOWN: "unknown",
};
const severity = z.string().transform((s) => SEVERITY_MAP[s.toUpperCase()] ?? "unknown");
/** Bounded strings: a malformed report can't blow up the database. */
const str = (max: number) => z.string().transform((s) => s.slice(0, max));

const vulnSchema = z.object({
  VulnerabilityID: z.string().min(1).max(100),
  PkgName: str(300),
  PkgPath: str(1000).optional(),
  InstalledVersion: str(200).default(""),
  FixedVersion: str(500).optional(),
  Severity: severity,
  Title: str(500).optional(),
});

const secretSchema = z.object({
  RuleID: str(200),
  Category: str(200).default(""),
  Severity: severity,
  Title: str(300),
  Layer: z.object({ DiffID: z.string().max(100).optional() }).optional(),
});

const resultSchema = z.object({
  Target: str(2000),
  Class: z.string().optional(),
  Type: z.string().optional(),
  Vulnerabilities: z.array(vulnSchema).nullish(),
  Secrets: z.array(secretSchema).nullish(),
});

const reportSchema = z.object({
  Metadata: z
    .object({
      ImageID: z.string().optional(),
      RepoTags: z.array(z.string()).nullish(),
      RepoDigests: z.array(z.string()).nullish(),
      OS: z.object({ Family: z.string(), Name: z.string(), EOSL: z.boolean().optional() }).nullish(),
    })
    .default({}),
  Results: z.array(resultSchema).nullish(),
});

export interface ParsedVulnerability {
  cveId: string;
  pkgName: string;
  pkgPath: string | null;
  target: string;
  installedVersion: string;
  fixedVersion: string | null;
  severity: VulnSeverity;
  title: string | null;
}

export interface ParsedSecret {
  path: string;
  layerDiffId: string | null;
  ruleId: string;
  category: string;
  title: string;
  severity: VulnSeverity;
}

export interface ParsedReport {
  imageId: string | null;
  repoTags: string[];
  repoDigests: string[];
  os: string | null;
  eosl: boolean;
  vulnerabilities: ParsedVulnerability[];
  secrets: ParsedSecret[];
}

export class ReportParseError extends Error {}

/**
 * Parse Trivy's `--format json` output. `inputPath` is the tar Trivy read:
 * Trivy prefixes OS targets with it, and it's a temp path nobody needs.
 */
export function parseTrivyReport(raw: string, inputPath: string): ParsedReport {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ReportParseError("Trivy's output isn't JSON");
  }
  const parsed = reportSchema.safeParse(json);
  if (!parsed.success) throw new ReportParseError("Trivy's report has an unexpected shape");
  const report = parsed.data;
  const os = report.Metadata.OS ? `${report.Metadata.OS.Family} ${report.Metadata.OS.Name}`.slice(0, 100) : null;

  const vulnerabilities: ParsedVulnerability[] = [];
  const seen = new Set<string>();
  const secrets: ParsedSecret[] = [];
  for (const result of report.Results ?? []) {
    const target = targetOf(result.Target, result.Class, os, inputPath);
    for (const v of result.Vulnerabilities ?? []) {
      const key = `${v.VulnerabilityID}\n${v.PkgName}\n${v.InstalledVersion}\n${v.PkgPath ?? target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      vulnerabilities.push({
        cveId: v.VulnerabilityID,
        pkgName: v.PkgName,
        pkgPath: v.PkgPath ?? null,
        target,
        installedVersion: v.InstalledVersion,
        fixedVersion: v.FixedVersion?.trim() ? v.FixedVersion.trim() : null,
        severity: v.Severity,
        title: v.Title?.trim() ? v.Title.trim() : null,
      });
    }
    for (const s of result.Secrets ?? []) {
      secrets.push({
        path: target,
        layerDiffId: s.Layer?.DiffID ?? null,
        ruleId: s.RuleID,
        category: s.Category,
        title: s.Title,
        severity: s.Severity,
      });
    }
  }
  return {
    imageId: report.Metadata.ImageID ?? null,
    repoTags: report.Metadata.RepoTags ?? [],
    repoDigests: report.Metadata.RepoDigests ?? [],
    os,
    eosl: report.Metadata.OS?.EOSL ?? false,
    vulnerabilities,
    secrets,
  };
}

function targetOf(target: string, cls: string | undefined, os: string | null, inputPath: string): string {
  // "…/scan-x/image.tar (alpine 3.10.0)": the OS, not the temp path.
  if (cls === "os-pkgs") return os ?? target.replace(inputPath, "").replace(/^\s*\(|\)\s*$/g, "").trim();
  const stripped = target.startsWith(inputPath) ? target.slice(inputPath.length) : target;
  return stripped.startsWith("/") ? stripped : `/${stripped}`;
}
