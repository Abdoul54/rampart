import { z } from "zod";
import type { EnvironmentStatus, EnvironmentType } from "./environments.ts";
import type { UserNotice } from "./notices.ts";
import type { Actor, FindingSeverity, Grade, SeverityCounts } from "./posture.ts";

/** Snapshots older than this are deleted. */
export const SNAPSHOT_RETENTION_DAYS = 400;
/** The fleet trend compares today's score with the snapshot this many days back. */
export const TREND_COMPARE_DAYS = 7;
/** "What changed": the last 24 hours. */
export const CHANGES_WINDOW_MS = 24 * 60 * 60 * 1000;

export const TREND_RANGES = [30, 90] as const;
export const trendQuerySchema = z.object({
  days: z.coerce
    .number()
    .int()
    .refine((d) => (TREND_RANGES as readonly number[]).includes(d), "days must be 30 or 90")
    .default(30),
});

/** A UTC day, YYYY-MM-DD. */
export const utcDay = (d: Date) => d.toISOString().slice(0, 10);
/** The UTC day `n` days before `day`. */
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return utcDay(d);
}

export interface ContainerCounts {
  running: number;
  total: number;
}

export interface PostureSnapshot {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  score: number;
  grade: Grade;
  findings: SeverityCounts;
  criticalCves: number | null;
  containers: ContainerCounts;
}

export interface PostureTrend {
  days: number;
  /** First and last UTC day of the range (inclusive). */
  from: string;
  to: string;
  /** Days with a snapshot, oldest first. Missing days are gaps (environment offline). */
  points: PostureSnapshot[];
}

export interface ScoreTrend {
  /** Score now minus the score on `since`. */
  delta: number;
  previous: number;
  /** The UTC day compared with. */
  since: string;
}

export interface FleetRow {
  id: string;
  name: string;
  type: EnvironmentType;
  status: EnvironmentStatus;
  lastSeenAt: string | null;
  /** null when the user can't read this environment's posture. */
  score: number | null;
  grade: Grade | null;
  trend: ScoreTrend | null;
  /** null when the user can't read scans here, or the count isn't known. */
  criticalCves: number | null;
  openFindings: SeverityCounts | null;
  /** The same, once for every service: what the score is made of. */
  scoreCounts: SeverityCounts | null;
  containers: ContainerCounts | null;
  /**
   * Set when the numbers come from the last snapshot (environment offline or
   * not evaluated yet): the UTC day of that snapshot.
   */
  asOf: string | null;
}

export interface FleetResponse {
  environments: FleetRow[];
}

export interface ChangedFinding {
  id: string;
  ruleId: string;
  title: string;
  severity: FindingSeverity;
  /** `shop/web`, or `nginx:1.27 (5 services)` for a problem in an image. */
  subject: string;
  at: string;
}

export interface NewCriticalCve {
  cveId: string;
  /** Tags (or short ids) of the in-use images that have it. */
  images: { id: string; name: string }[];
  fixable: boolean;
}

export interface DeployChange {
  at: string;
  action: "deploy" | "down" | "create" | "delete";
  stack: string;
  outcome: "success" | "failure";
  /** Only for users who can read the audit log. */
  actor: Actor | null;
}

export interface ContainerChanges {
  /** Removed through Rampart (audit log). */
  removed: { at: string; name: string; actor: Actor | null }[];
  /** Subjects (service or container name) seen for the first time in the window. */
  appeared: string[];
  /** Subjects whose last container went away in the window. */
  disappeared: string[];
  /** Yesterday's snapshot vs now: also catches changes made outside Rampart. */
  counts: { before: ContainerCounts | null; beforeDay: string | null; now: ContainerCounts | null };
}

export interface EnvironmentChanges {
  since: string;
  until: string;
  /** null: no permission for that part. */
  findings: { opened: ChangedFinding[]; fixed: ChangedFinding[]; openedCount: number; fixedCount: number } | null;
  cves: { items: NewCriticalCve[]; available: boolean } | null;
  deploys: DeployChange[] | null;
  containers: ContainerChanges | null;
}

export const ONBOARDING_STEPS = ["environment", "scan", "posture", "risk", "invite", "two_factor"] as const;
export type OnboardingStepId = (typeof ONBOARDING_STEPS)[number];

export interface OnboardingStep {
  id: OnboardingStepId;
  done: boolean;
  /** Where to go to do it (null: nothing the user can open). */
  href: string | null;
  /** A recommendation: the user can dismiss this step alone, by dismissing this notice. */
  notice?: UserNotice;
}

export interface Onboarding {
  /** Show the checklist: not dismissed and not complete. */
  visible: boolean;
  dismissed: boolean;
  complete: boolean;
  steps: OnboardingStep[];
}

/**
 * Score now vs the snapshot `TREND_COMPARE_DAYS` back: that exact day, else the
 * nearest day within one day of it (preferring the older). null without one.
 */
export function scoreTrend(points: Pick<PostureSnapshot, "day" | "score">[], today: string, score: number): ScoreTrend | null {
  const byDay = new Map(points.map((p) => [p.day, p.score]));
  const target = addDays(today, -TREND_COMPARE_DAYS);
  for (const day of [target, addDays(target, -1), addDays(target, 1)]) {
    const previous = byDay.get(day);
    if (previous !== undefined) return { delta: score - previous, previous, since: day };
  }
  return null;
}
