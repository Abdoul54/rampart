import { z } from "zod";
import { BULK_MAX_ITEMS } from "./bulk.ts";
import { ACCEPT_DEFAULT_DAYS, ACCEPT_MAX_DAYS, csvOf } from "./posture.ts";
import { parseImageRef } from "./resources.ts";

/*
 * Image scans (Trivy). Scans are keyed by the image id (the config digest,
 * which every image has, including local builds); registry digests are kept
 * too. Images themselves are never stored: lists come live from Docker and
 * are joined to the latest scan of each image id.
 */

/** Trivy's severities, lowercased. "unknown" has no score of its own. */
export const VULN_SEVERITIES = ["critical", "high", "medium", "low", "unknown"] as const;
export type VulnSeverity = (typeof VULN_SEVERITIES)[number];

/** cancelled: taken out of the queue by a user before it ran. */
export const SCAN_STATUSES = ["queued", "scanning", "done", "failed", "cancelled"] as const;
export type ScanStatus = (typeof SCAN_STATUSES)[number];

/**
 * Why a scan ran. manual and pull go first; event and sweep next; initial
 * (unscanned in-use images at startup) last, one at a time.
 */
export const SCAN_TRIGGERS = ["manual", "pull", "event", "sweep", "initial"] as const;
export type ScanTrigger = (typeof SCAN_TRIGGERS)[number];

export type SeverityCounts5 = Record<VulnSeverity, number>;

export interface ScanSummary {
  counts: SeverityCounts5;
  /** Per severity: how many have a fixed version. */
  fixable: SeverityCounts5;
  secrets: number;
  /** e.g. "alpine 3.10.0"; null for distroless or unknown. */
  os: string | null;
  /** The OS release is past its end of support. */
  eosl: boolean;
}

export interface ScanView {
  id: string;
  imageId: string;
  imageRef: string | null;
  status: ScanStatus;
  trigger: ScanTrigger;
  requestedBy: { id: string; name: string } | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  scannerVersion: string | null;
  /** When the vulnerability DB used for this scan was built. */
  dbUpdatedAt: string | null;
  summary: ScanSummary | null;
}

/** A scan in an environment's queue. */
export interface WaitingScan extends ScanView {
  /** The environment's agent isn't connected: the scan runs once it is, however long that takes. */
  waitingForAgent: boolean;
}

/** Vulnerabilities page: one row per image on the host. */
export interface ImageVulnRow {
  /** sha256:… */
  id: string;
  /** Tags, or `<none>` for an untagged image. */
  tags: string[];
  repositories: string[];
  containers: number;
  runningContainers: number;
  /** Not scanned yet, queued, scanning, or the latest scan's outcome. */
  status: ScanStatus | "not_scanned";
  /** Severity counts without accepted CVEs. */
  counts: SeverityCounts5 | null;
  fixable: number | null;
  accepted: number;
  secrets: number | null;
  /** Worst non-accepted severity, or null (clean or not scanned). */
  worst: VulnSeverity | null;
  lastScanAt: string | null;
  error: string | null;
  /** The latest scan ran on an older vulnerability DB. */
  stale: boolean;
}

export interface CriticalCveSummary {
  /** Distinct non-accepted critical CVE ids across in-use images. */
  count: number;
  /** In how many in-use images. */
  images: number;
}

export interface InitialScanProgress {
  total: number;
  done: number;
}

export interface VulnerabilitiesResponse {
  images: ImageVulnRow[];
  critical: CriticalCveSummary;
  /** null once the startup scan of unscanned in-use images is finished. */
  initial: InitialScanProgress | null;
  /** The scanner can't run scans right now (no Trivy, no DB): why. */
  unavailable: string | null;
}

export interface VulnAcceptance {
  id: string;
  repository: string;
  cveId: string;
  reason: string;
  acceptedBy: { id: string; name: string } | null;
  acceptedAt: string;
  acceptedUntil: string;
  /** Set when revoked or replaced by an extension. */
  endedAt: string | null;
  endedBy: { id: string; name: string } | null;
  endReason: "revoked" | "extended" | null;
}

export interface VulnerabilityView {
  id: string;
  cveId: string;
  severity: VulnSeverity;
  pkgName: string;
  /** Path inside the image for language packages, else null. */
  pkgPath: string | null;
  /** "alpine 3.10.0" or the lockfile/jar path. */
  target: string;
  installedVersion: string;
  fixedVersion: string | null;
  title: string | null;
  /** NVD or GitHub advisory, else null. */
  advisoryUrl: string | null;
  /** The active acceptance covering it, if any. */
  acceptance: VulnAcceptance | null;
}

/** Secret findings: where and which rule, never the matched text. */
export interface ImageSecretView {
  id: string;
  /** File path inside the image. */
  path: string;
  /** Layer diff id (sha256:…), if Trivy reported it. */
  layer: string | null;
  ruleId: string;
  category: string;
  title: string;
  severity: VulnSeverity;
}

export interface ImageScanDetail {
  id: string;
  tags: string[];
  repositories: string[];
  containers: { id: string; name: string; state: string }[];
  status: ImageVulnRow["status"];
  latest: ScanView | null;
  /** Queued or running right now. */
  active: ScanView | null;
  history: ScanView[];
  counts: SeverityCounts5 | null;
  accepted: number;
}

export interface CveImageHit {
  imageId: string;
  tags: string[];
  severity: VulnSeverity;
  pkgName: string;
  accepted: boolean;
}

export interface TrivyDbStatus {
  /** ok: usable. missing: never downloaded. error: last update failed (an older DB may still be usable). */
  state: "ok" | "missing" | "updating" | "error";
  version: number | null;
  updatedAt: string | null;
  nextUpdate: string | null;
  downloadedAt: string | null;
  lastAttemptAt: string | null;
  error: string | null;
}

export interface ScannerStatus {
  trivy: { installed: boolean; path: string; version: string | null; expectedVersion: string; error: string | null };
  db: TrivyDbStatus;
  javaDb: TrivyDbStatus & { needed: boolean };
  settings: {
    concurrency: number;
    timeoutMinutes: number;
    offlineScan: boolean;
    skipDbUpdate: boolean;
    dbRepository: string | null;
    javaDbRepository: string | null;
  };
  queue: {
    running: { scanId: string; imageId: string; imageRef: string | null; trigger: ScanTrigger; startedAt: string }[];
    /** waitingFor: the environment whose agent it waits for, or null (it waits its turn). */
    queued: { scanId: string; imageId: string; imageRef: string | null; trigger: ScanTrigger; waitingFor: string | null }[];
  };
  /** Why scans can't run right now, or null. */
  unavailable: string | null;
}

// ---- Inputs

/** Docker image ids in URLs: 64 hex, with or without the sha256: prefix. */
export const scanImageIdSchema = z
  .string()
  .regex(/^(?:sha256:)?[a-f0-9]{64}$/, "Invalid image id")
  .transform((s) => (s.startsWith("sha256:") ? s : `sha256:${s}`));

/** Scans to take out of an environment's queue, by image (one scan per image waits at a time). */
export const cancelScansSchema = z.object({
  imageIds: z
    .array(scanImageIdSchema)
    .min(1, "Select at least one scan")
    .max(BULK_MAX_ITEMS, `At most ${BULK_MAX_ITEMS} scans at a time`)
    .transform((ids) => [...new Set(ids)]),
});

/** CVE-2021-36159, GHSA-xxxx-xxxx-xxxx, or a distro id such as ALAS-2023-123. */
export const vulnIdSchema = z.string().regex(/^[A-Z][A-Z0-9]{1,15}-[A-Za-z0-9:._-]{1,60}$/, "Not a vulnerability id");

export const vulnQuerySchema = z.object({
  severity: csvOf(VULN_SEVERITIES),
  fixable: z.enum(["true", "false"]).optional(),
  pkg: z.string().trim().max(200).optional(),
  accepted: z.enum(["true", "false"]).optional(),
});
export type VulnQuery = z.infer<typeof vulnQuerySchema>;

export const acceptVulnSchema = z.object({
  repository: z.string().trim().min(1).max(255),
  cveId: vulnIdSchema,
  reason: z.string().trim().min(10, "Explain why the risk is acceptable (at least 10 characters)").max(1000),
  days: z.number().int().min(1).max(ACCEPT_MAX_DAYS).default(ACCEPT_DEFAULT_DAYS),
});
export type AcceptVulnInput = z.infer<typeof acceptVulnSchema>;

// ---- Helpers

/**
 * The repository an acceptance is scoped to: registry/path without tag or
 * digest, with Docker's defaults made explicit (nginx → docker.io/library/nginx).
 */
export function normalizeRepository(ref: string): string | null {
  const parsed = parseImageRef(ref);
  if (!parsed) return null;
  let repo = parsed.repository;
  const first = repo.split("/")[0] ?? "";
  const hasRegistry = repo.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
  if (!hasRegistry) repo = `docker.io/${repo}`;
  if (/^docker\.io\/[^/]+$/.test(repo)) repo = repo.replace("docker.io/", "docker.io/library/");
  if (repo.startsWith("index.docker.io/")) repo = repo.replace("index.docker.io/", "docker.io/");
  return repo;
}

/** Repositories of an image from its tags and registry digests (deduplicated). */
export function imageRepositories(refs: readonly string[]): string[] {
  const out = new Set<string>();
  for (const r of refs) {
    if (!r || r.startsWith("<none>")) continue;
    const repo = normalizeRepository(r);
    if (repo) out.add(repo);
  }
  return [...out].sort();
}

/**
 * Advisory link for a vulnerability id: NVD for CVEs, GitHub for GHSAs.
 * Built from the id itself (never from the scanner's URL), so it can only
 * point at those two sites.
 */
export function advisoryUrl(id: string): string | null {
  if (/^CVE-\d{4}-\d{4,7}$/.test(id)) return `https://nvd.nist.gov/vuln/detail/${id}`;
  if (/^GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}$/.test(id)) return `https://github.com/advisories/${id}`;
  return null;
}

export const emptyCounts5 = (): SeverityCounts5 => ({ critical: 0, high: 0, medium: 0, low: 0, unknown: 0 });
