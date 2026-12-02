import { SEVERITIES, type Severity } from "./types.ts";

/**
 * Posture score: start at 100, subtract a penalty per open finding, floor 0.
 * Accepted, fixed and removed findings don't count. The environment score is
 * the mean of its subjects' scores, and an open critical caps its grade at D.
 */

export const PENALTIES: Readonly<Record<Severity, number>> = { critical: 25, high: 10, medium: 4, low: 1 };

export type Grade = "A" | "B" | "C" | "D" | "F";
export const GRADE_BANDS: readonly { grade: Grade; min: number }[] = [
  { grade: "A", min: 90 },
  { grade: "B", min: 80 },
  { grade: "C", min: 70 },
  { grade: "D", min: 60 },
  { grade: "F", min: 0 },
];
/** The best grade an environment can have while a critical finding is open. */
export const CRITICAL_GRADE_CAP: Grade = "D";

export function gradeOf(score: number): Grade {
  return GRADE_BANDS.find((b) => score >= b.min)?.grade ?? "F";
}

export type SeverityCounts = Record<Severity, number>;

export function countSeverities(severities: readonly Severity[]): SeverityCounts {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const s of severities) counts[s]++;
  return counts;
}

export interface Score {
  score: number;
  grade: Grade;
  penalty: number;
  counts: SeverityCounts;
}

/** Container or stack: 100 minus the penalties of its open findings. */
export function scoreFindings(severities: readonly Severity[]): Score {
  const counts = countSeverities(severities);
  const penalty = SEVERITIES.reduce((sum, s) => sum + counts[s] * PENALTIES[s], 0);
  const score = Math.max(0, 100 - penalty);
  return { score, grade: gradeOf(score), penalty, counts };
}

export interface EnvironmentScore {
  score: number;
  grade: Grade;
  /** Grade before the critical cap. */
  uncappedGrade: Grade;
  cappedByCritical: boolean;
  subjects: number;
  counts: SeverityCounts;
}

/** Mean of the subjects' scores (each subject: the open severities of one service or container). */
export function environmentScore(subjects: readonly (readonly Severity[])[]): EnvironmentScore {
  const scores = subjects.map((s) => scoreFindings(s).score);
  const score = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : 100;
  const counts = countSeverities(subjects.flat());
  const uncappedGrade = gradeOf(score);
  const rank = (g: Grade) => GRADE_BANDS.findIndex((b) => b.grade === g);
  const cappedByCritical = counts.critical > 0 && rank(uncappedGrade) < rank(CRITICAL_GRADE_CAP);
  return { score, grade: cappedByCritical ? CRITICAL_GRADE_CAP : uncappedGrade, uncappedGrade, cappedByCritical, subjects: subjects.length, counts };
}
