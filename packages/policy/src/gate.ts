import { effectiveAction, type PolicyMode, type PolicySpec, ruleAction, unscannedAction } from "./policy.ts";
import { RULES_BY_ID } from "./rules.ts";
import { SEVERITIES, type Severity } from "./types.ts";

/**
 * The gate: one policy applied to what a deploy would run. Pure: the caller
 * says which findings are accepted (risk acceptances, CVE acceptances already
 * left out of image facts) and which are a verified documented exception.
 */

export interface GateFinding {
  ruleId: string;
  severity: Severity;
  /** `project/service` (or a container name for running containers). */
  subject: string;
  service: string | null;
  /** Evidence: names and settings, never values. */
  detail: string;
  /** An active risk acceptance covers it. */
  accepted: boolean;
  /** A verified documented exception that exempts it (Rampart's own socket proxy). */
  exemptReason?: string | null;
}

/** An image the deploy would run that has no scan of its digest yet. */
export interface GateUnscanned {
  subject: string;
  service: string | null;
  image: string;
}

export const GATE_STATUSES = ["blocking", "warning", "accepted", "exempt"] as const;
export type GateStatus = (typeof GATE_STATUSES)[number];

export interface GateItem {
  /** Stable within a deploy: an override names the blocking items it was shown. */
  key: string;
  kind: "finding" | "unscanned";
  status: GateStatus;
  ruleId: string | null;
  title: string;
  severity: Severity | null;
  subject: string;
  service: string | null;
  detail: string;
  image: string | null;
  remediation: { text: string; compose: string } | null;
  /** The policy's action is block (whatever the mode): what block mode would stop. */
  wouldBlock: boolean;
  exemptReason: string | null;
}

export interface GateResult {
  policy: string;
  mode: PolicyMode;
  /** At least one blocking item: the deploy needs a fix, an acceptance or an override. */
  blocked: boolean;
  items: GateItem[];
  counts: Record<GateStatus, number>;
}

export const UNSCANNED_REMEDIATION = {
  text: "Pull the image and scan it (Images → Scan), then deploy again. The gate judges an image by the scan of its digest, and never pulls or scans during a deploy.",
  compose: "",
};

export const gateItemKey = (kind: GateItem["kind"], subject: string, idOrImage: string) => `${kind}:${subject}:${idOrImage}`;

const STATUS_ORDER: Record<GateStatus, number> = { blocking: 0, warning: 1, accepted: 2, exempt: 3 };
const sevIndex = (s: Severity | null) => (s ? SEVERITIES.indexOf(s) : SEVERITIES.length);

export function gate(policy: PolicySpec, input: { findings: readonly GateFinding[]; unscanned?: readonly GateUnscanned[] }): GateResult {
  const items: GateItem[] = [];
  for (const f of input.findings) {
    const action = effectiveAction(policy, f.ruleId, f.severity);
    if (action === "off") continue;
    const rule = RULES_BY_ID.get(f.ruleId);
    const status: GateStatus = f.exemptReason ? "exempt" : f.accepted ? "accepted" : action === "block" ? "blocking" : "warning";
    items.push({
      key: gateItemKey("finding", f.subject, f.ruleId),
      kind: "finding",
      status,
      ruleId: f.ruleId,
      title: rule?.title ?? f.ruleId,
      severity: f.severity,
      subject: f.subject,
      service: f.service,
      detail: f.detail,
      image: null,
      remediation: rule ? { text: rule.remediation.text, compose: rule.remediation.compose } : null,
      wouldBlock: ruleAction(policy, f.ruleId, f.severity) === "block",
      exemptReason: f.exemptReason ?? null,
    });
  }
  const unscanned = unscannedAction(policy);
  if (unscanned !== "allow") {
    for (const u of input.unscanned ?? []) {
      items.push({
        key: gateItemKey("unscanned", u.subject, u.image),
        kind: "unscanned",
        status: unscanned === "block" ? "blocking" : "warning",
        ruleId: null,
        title: "Image not scanned yet",
        severity: null,
        subject: u.subject,
        service: u.service,
        detail: `${u.image} has no scan of its digest on this host`,
        image: u.image,
        remediation: UNSCANNED_REMEDIATION,
        wouldBlock: policy.images.unscanned === "block",
        exemptReason: null,
      });
    }
  }
  items.sort(
    (a, b) =>
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
      sevIndex(a.severity) - sevIndex(b.severity) ||
      (a.service ?? a.subject).localeCompare(b.service ?? b.subject) ||
      a.key.localeCompare(b.key),
  );
  const counts = { blocking: 0, warning: 0, accepted: 0, exempt: 0 };
  for (const i of items) counts[i.status]++;
  return { policy: policy.name, mode: policy.mode, blocked: counts.blocking > 0, items, counts };
}

/** The keys an override must name: exactly the current blocking items. */
export function blockingKeys(result: GateResult): string[] {
  return result.items.filter((i) => i.status === "blocking").map((i) => i.key);
}
