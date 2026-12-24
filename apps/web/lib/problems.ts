import { type BulkItemResult, type BulkResult, type Finding, groupFindings, groupImage, imageUsers, type TopFinding } from "@rampart/shared";

/**
 * A row in a list of findings: one finding, or one problem in an image with
 * the finding of every service using it. What's done to a row is done to its
 * findings one by one; each keeps its own status and history.
 */
export interface Problem {
  /** The same as long as the problem is, whichever services have it: a row's id. */
  key: string;
  /** What its link opens: a finding that is still open, if there is one. */
  lead: Finding;
  /** Never empty; `lead` is one of them. */
  members: Finding[];
  /** The image and who uses it ("5 services"), when it's about more than one; else null. */
  image: string | null;
  users: string | null;
  /** Since the first of them got its status. */
  since: string;
  /** How many of them are accepted. */
  accepted: number;
  /** All accepted: when the first acceptance ends. */
  until: string | null;
}

/** ISO dates sort as text. */
const earliest = (dates: (string | null)[]) => dates.filter((d) => d !== null).sort()[0] ?? null;

export function problemsOf(findings: readonly Finding[]): Problem[] {
  return groupFindings(findings).map(({ key, members: unsorted }) => {
    const members = [...unsorted].sort((a, b) => a.subject.localeCompare(b.subject)) as typeof unsorted;
    const many = members.length > 1;
    const accepted = members.filter((f) => f.status === "accepted");
    return {
      key,
      lead: members.find((f) => f.status === "open") ?? members[0],
      members,
      image: many ? groupImage(members[0]) : null,
      users: many ? imageUsers(members) : null,
      since: earliest(members.map((f) => f.statusChangedAt)) ?? members[0].statusChangedAt,
      accepted: accepted.length,
      until: accepted.length === members.length ? earliest(accepted.map((f) => f.acceptedUntil)) : null,
    };
  });
}

/** One of the summary's worst: the API grouped them already, and names the one to open. */
export const topProblem = (f: TopFinding): Problem => ({
  key: f.id,
  lead: f,
  members: [f],
  image: f.users ? groupImage(f) : null,
  users: f.users,
  since: f.statusChangedAt,
  accepted: 0,
  until: null,
});

/** "RP-C001 on shop/web", "RP-I004 in nginx:1.27 (5 services)". */
export const problemName = (p: Problem) => (p.image ? `${p.lead.ruleId} in ${p.image} (${p.users})` : `${p.lead.ruleId} on ${p.lead.subject}`);

/**
 * A bulk result per problem, like the list it was picked from. A problem is
 * only done when all its findings are; what stopped one is said with its name.
 */
export function resultByProblem(result: BulkResult, problems: readonly Problem[]): BulkResult {
  const byId = new Map(result.results.map((r) => [r.id, r]));
  const counts = { done: 0, skipped: 0, failed: 0 };
  const results = problems.map((p): BulkItemResult => {
    const own = p.members.flatMap((f) => {
      const r = byId.get(f.id);
      return r ? [{ ...r, subject: f.subject }] : [];
    });
    const bad = own.find((r) => r.status === "failed") ?? own.find((r) => r.status === "skipped");
    const status = bad?.status ?? "done";
    counts[status]++;
    return { id: p.key, name: problemName(p), status, reason: bad?.reason ? (own.length > 1 ? `${bad.subject}: ${bad.reason}` : bad.reason) : null };
  });
  return { counts, results };
}
