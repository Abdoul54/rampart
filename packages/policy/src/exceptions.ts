/**
 * Findings Bulkhead documents as expected on its own deployment. They are
 * still reported and still need an admin to accept them: this only supplies
 * the explanation and a suggested reason.
 */

/** Label on every container that is part of Bulkhead (the app and its socket proxy). */
export const SELF_LABEL = "bulkhead.self";

export interface DocumentedException {
  ruleId: string;
  /** Why the finding is expected; shown in the panel and prefilled as the acceptance reason. */
  reason: string;
}

export const DOCUMENTED_EXCEPTIONS: readonly DocumentedException[] = [
  {
    ruleId: "BH-C002",
    reason:
      "Bulkhead's socket proxy is the one container that talks to Docker directly. It allows only the API sections Bulkhead uses, refuses the rest, runs unprivileged with a read-only filesystem, and is reachable only on Bulkhead's internal network.",
  },
];

/** The documented reason when this finding is on a Bulkhead container, else null. */
export function documentedException(ruleId: string, labels: Record<string, string> | null | undefined): string | null {
  if (labels?.[SELF_LABEL] !== "true") return null;
  return DOCUMENTED_EXCEPTIONS.find((e) => e.ruleId === ruleId)?.reason ?? null;
}
