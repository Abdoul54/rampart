import type { FindingSeverity, FindingStatus } from "./posture.ts";

/*
 * One problem in an image is one finding to look at, however many services run
 * the image. Findings stay one per rule and service underneath (their status,
 * acceptance, history and share of the score are the service's own): grouping
 * is only how they're listed and counted, so it never changes a finding.
 */

export interface FindingGroup<T> {
  /** `rule:image` (and the status, once it's over), or the finding's own id. */
  key: string;
  /** Never empty, in the order given. */
  members: [T, ...T[]];
}

/** What grouping looks at. `imageId` is set for image rules only, once an evaluation has seen the image. */
export interface Groupable {
  id: string;
  ruleId: string;
  status: FindingStatus;
  imageId: string | null;
}

/** Open and accepted go together: they're about services using the image now. Fixed and removed ones don't use it any more. */
export function findingGroupKey(f: Groupable): string {
  if (!f.imageId) return f.id;
  const live = f.status === "open" || f.status === "accepted";
  return `${f.ruleId}:${f.imageId}${live ? "" : `:${f.status}`}`;
}

/** One group per rule and image; every other finding is its own. Groups come in the order of their first finding. */
export function groupFindings<T extends Groupable>(findings: readonly T[]): FindingGroup<T>[] {
  const groups = new Map<string, FindingGroup<T>>();
  for (const f of findings) {
    const key = findingGroupKey(f);
    const group = groups.get(key);
    if (group) group.members.push(f);
    else groups.set(key, { key, members: [f] });
  }
  return [...groups.values()];
}

/** Findings by severity, a problem in an image once (an image rule's severity is the same for every service). */
export function countGroups(findings: readonly (Groupable & { severity: FindingSeverity })[]): Record<FindingSeverity, number> {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const g of groupFindings(findings)) counts[g.members[0].severity]++;
  return counts;
}

/** "5 services", "2 services, 1 container": who a group is about. */
export function imageUsers(findings: readonly { targetType: "service" | "container" }[]): string {
  const services = findings.filter((f) => f.targetType === "service").length;
  const containers = findings.length - services;
  const count = (n: number, noun: string) => (n ? [`${n} ${noun}${n === 1 ? "" : "s"}`] : []);
  return [...count(services, "service"), ...count(containers, "container")].join(", ");
}

/** What the container calls the image; short when it runs it by its id. */
export function groupImage(f: { imageRef: string | null; imageId: string | null }): string {
  return (f.imageRef ?? f.imageId ?? "").replace(/^sha256:([a-f0-9]{12})[a-f0-9]+$/, "$1");
}

/** Who a group is about: `shop/web`, or `nginx:1.27 (5 services)`. */
export function groupSubject(members: readonly { subject: string; targetType: "service" | "container"; imageRef: string | null; imageId: string | null }[]): string {
  const [first] = members;
  if (!first) return "";
  return members.length === 1 ? first.subject : `${groupImage(first)} (${imageUsers(members)})`;
}
