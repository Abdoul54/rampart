import type { GateResult, SecretRef } from "@rampart/policy";
import { z } from "zod";

/** Mirrors @rampart/policy (the engine) for the API contract. */
export const FINDING_SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

/** open | accepted | fixed (no longer violated) | removed (the container or service is gone). */
export const FINDING_STATUSES = ["open", "accepted", "fixed", "removed"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export const ACCEPT_DEFAULT_DAYS = 90;
export const ACCEPT_MAX_DAYS = 365;

export const acceptFindingSchema = z.object({
  reason: z.string().trim().min(10, "Explain why the risk is acceptable (at least 10 characters)").max(1000),
  days: z.number().int().min(1).max(ACCEPT_MAX_DAYS).default(ACCEPT_DEFAULT_DAYS),
});
export type AcceptFindingInput = z.infer<typeof acceptFindingSchema>;

export const revokeAcceptanceSchema = z.object({ reason: z.string().trim().max(1000).optional() });

export const csvOf = <T extends string>(values: readonly [T, ...T[]]) =>
  z
    .string()
    .optional()
    .transform((s, ctx) => {
      if (!s) return undefined;
      const parts = s.split(",").filter(Boolean);
      for (const p of parts) {
        if (!(values as readonly string[]).includes(p)) {
          ctx.addIssue({ code: "custom", message: `Unknown value: ${p}` });
          return z.NEVER;
        }
      }
      return parts as T[];
    });

/** Rule ids before the rename to Rampart (BH-C001…), as old audit rows and links still carry them. */
export const LEGACY_RULE_PREFIX = "BH-";

/**
 * The current id of a posture rule: RP-C001 for a pre-rename BH-C001, anything
 * else unchanged. Findings were migrated (0011); audit rows are hash-chained and
 * keep the id they were written with, so the UI maps them through this.
 */
export function currentRuleId(id: string): string {
  return /^BH-[A-Z]\d{3}$/.test(id) ? `RP-${id.slice(LEGACY_RULE_PREFIX.length)}` : id;
}

export const findingsQuerySchema = z.object({
  severity: csvOf(FINDING_SEVERITIES),
  status: csvOf(FINDING_STATUSES),
  // Old links may still say BH-…: accepted and mapped to the current id.
  rule: z.string().regex(/^(RP|BH)-[A-Z]\d{3}$/).transform(currentRuleId).optional(),
  /** Compose project name. */
  stack: z.string().max(255).optional(),
  /** Container id (or name): its subject's findings. */
  container: z.string().max(255).optional(),
});

export interface Actor {
  id: string;
  name: string;
}

export interface AffectedContainer {
  id: string;
  name: string;
  state: string;
}

export interface Finding {
  id: string;
  ruleId: string;
  title: string;
  severity: FindingSeverity;
  category: string;
  targetType: "service" | "container";
  /** `project/service` or the container name. */
  subject: string;
  project: string | null;
  status: FindingStatus;
  detail: string;
  firstSeenAt: string;
  lastSeenAt: string;
  statusChangedAt: string;
  acceptedBy: Actor | null;
  reason: string | null;
  acceptedUntil: string | null;
  /** Containers violating the rule at the last evaluation. */
  containers: AffectedContainer[];
  /**
   * Image rules (RP-I…): the image of the latest evidence. One problem in an
   * image is listed and counted once (`groupFindings`), however many services
   * use it. null for the other rules, and until 0.8.1 has evaluated the host.
   */
  imageId: string | null;
  /** What the container calls that image (`nginx:1.27`). */
  imageRef: string | null;
  /** RP-I004, while accepted: the secrets the acceptance covers. Another one opens the finding again. */
  acceptedSecrets: SecretRef[] | null;
  /** Set when this is a documented exception on Rampart's own containers. */
  exception: string | null;
  /** With some exceptions: where the setup without this finding is documented. */
  exceptionLink: string | null;
  /**
   * An image rule (RP-I…) whose subject now runs an image that isn't scanned
   * yet: the status is held until the scan finishes, then re-evaluated.
   */
  awaitingScan: boolean;
  /** A verified documented exception policies don't count (Rampart's own socket proxy). */
  exempt: boolean;
  /**
   * The block-mode policy this open finding violates (the subject's effective
   * policy: its stack's, else the environment's), else null. Flagged only:
   * running containers are never stopped.
   */
  violatesPolicy: string | null;
}

export interface FindingEvent {
  at: string;
  from: FindingStatus | null;
  to: FindingStatus;
  /** null: Rampart's evaluator. */
  actor: Actor | null;
  reason: string | null;
  acceptedUntil: string | null;
}

export interface FindingDetail extends Finding {
  history: FindingEvent[];
  /** Image rules: the open and accepted findings of every service using this image, this one included. */
  group: Finding[];
}

/** One of the worst open problems. */
export interface TopFinding extends Finding {
  /** "5 services": who else the image problem is about; null when it's this subject alone. */
  users: string | null;
}

export type Grade = "A" | "B" | "C" | "D" | "F";
export type SeverityCounts = Record<FindingSeverity, number>;

export interface SubjectScore {
  subject: string;
  targetType: "service" | "container";
  project: string | null;
  score: number;
  grade: Grade;
  counts: SeverityCounts;
}

export interface PostureSummary {
  /** null until the first evaluation of this environment. */
  evaluatedAt: string | null;
  evaluating: boolean;
  /** Why the last evaluation failed (Docker unreachable…). */
  error: string | null;
  score: number;
  grade: Grade;
  uncappedGrade: Grade;
  cappedByCritical: boolean;
  /** Open findings by severity, a problem in an image once. */
  counts: SeverityCounts;
  /** Open findings by severity, once for every service: what the score is made of. */
  scoreCounts: SeverityCounts;
  statusCounts: Record<FindingStatus, number>;
  subjects: SubjectScore[];
  /** Highest-severity open findings, oldest first. */
  top: TopFinding[];
  /** The environment's policy. */
  policy: { id: string; name: string; mode: "warn" | "block" };
  /** Open findings that violate a block-mode policy (flagged, never stopped). */
  policyViolations: number;
}

export interface ScoreSummary {
  score: number;
  grade: Grade;
  penalty: number;
  counts: SeverityCounts;
}

export interface FindingsResponse {
  findings: Finding[];
  /** Score of the container or stack the list was filtered on. */
  score: ScoreSummary | null;
}

/** A finding from the pre-deploy compose check (not stored). */
export interface ComposeFinding {
  ruleId: string;
  title: string;
  severity: FindingSeverity;
  service: string;
  detail: string;
  exception: string | null;
  exceptionLink: string | null;
  /** An active risk acceptance on `stack/service` covers it: it doesn't block. */
  accepted: boolean;
  /** RP-I004: the secrets found, by rule id and path. */
  secrets?: SecretRef[];
}

export interface ComposeCheckResult {
  findings: ComposeFinding[];
  counts: SeverityCounts;
  /** Services whose image isn't on the host yet: user and healthcheck are judged after deploy. */
  imagesUnknown: string[];
  /** The stack's effective policy applied to these findings (and to unscanned images). */
  gate: GateResult;
  policy: { id: string; name: string; mode: "warn" | "block"; builtIn: boolean };
}
