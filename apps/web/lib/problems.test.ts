import type { BulkItemResult, BulkResult, Finding } from "@rampart/shared";
import { describe, expect, it } from "vitest";
import { problemName, problemsOf, resultByProblem } from "./problems";

const f = (id: string, patch: Partial<Finding> = {}): Finding => ({
  id,
  ruleId: "RP-I004",
  title: "Secret in the image",
  severity: "critical",
  category: "image",
  subject: `shop/${id}`,
  targetType: "service",
  project: "shop",
  detail: "1 secret",
  status: "open",
  firstSeenAt: "2026-12-01T00:00:00.000Z",
  lastSeenAt: "2026-12-20T00:00:00.000Z",
  statusChangedAt: "2026-12-10T00:00:00.000Z",
  acceptedBy: null,
  reason: null,
  acceptedUntil: null,
  containers: [],
  imageId: "sha256:a",
  imageRef: "acme/shop:1",
  acceptedSecrets: null,
  exception: null,
  exceptionLink: null,
  exempt: false,
  awaitingScan: false,
  violatesPolicy: null,
  ...patch,
});

describe("problemsOf", () => {
  it("one row for an image, with who uses it, since the first service was hit", () => {
    const [p, ...rest] = problemsOf([f("web"), f("api", { statusChangedAt: "2026-12-02T00:00:00.000Z" }), f("cron", { targetType: "container" })]);
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ key: "RP-I004:sha256:a", image: "acme/shop:1", users: "2 services, 1 container", since: "2026-12-02T00:00:00.000Z", accepted: 0 });
    expect(problemName(p!)).toBe("RP-I004 in acme/shop:1 (2 services, 1 container)");
  });

  it("a finding of its own keeps its service", () => {
    const [p] = problemsOf([f("web")]);
    expect(p).toMatchObject({ image: null, users: null, lead: { id: "web" } });
    expect(problemName(p!)).toBe("RP-I004 on shop/web");
    expect(problemsOf([f("a", { ruleId: "RP-C001", imageId: null }), f("b", { ruleId: "RP-C001", imageId: null })]).map((x) => x.key)).toEqual(["a", "b"]);
  });

  it("opens on a service that is still open, and counts the accepted ones", () => {
    const accepted = { status: "accepted", acceptedUntil: "2027-02-01T00:00:00.000Z" } as const;
    expect(problemsOf([f("web", accepted), f("api"), f("cron", accepted)])[0]).toMatchObject({ lead: { id: "api" }, accepted: 2, until: null });
    // All accepted: until the first of them ends.
    expect(problemsOf([f("web", accepted), f("api", { ...accepted, acceptedUntil: "2027-01-10T00:00:00.000Z" })])[0]).toMatchObject({ accepted: 2, until: "2027-01-10T00:00:00.000Z" });
  });

  it("lists the services by name, whatever order they came in", () => {
    expect(problemsOf([f("web"), f("api"), f("cron")])[0]?.members.map((m) => m.subject)).toEqual(["shop/api", "shop/cron", "shop/web"]);
  });

  it("the same problem keeps its key when services come, go or are accepted: a selected row stays selected", () => {
    const key = (list: Finding[]) => problemsOf(list)[0]?.key;
    expect(key([f("web"), f("api")])).toBe(key([f("api", { status: "accepted" }), f("cron")]));
    expect(key([f("web")])).toBe(key([f("web"), f("api")]));
  });
});

describe("resultByProblem", () => {
  const r = (id: string, status: BulkItemResult["status"], reason: string | null = null): BulkItemResult => ({ id, name: id, status, reason });
  /** resultByProblem reads the results alone. */
  const of = (...results: BulkItemResult[]): BulkResult => ({ counts: { done: 0, skipped: 0, failed: 0 }, results });
  const problems = problemsOf([f("web"), f("api"), f("db", { imageId: "sha256:b", imageRef: "postgres:18" })]);

  it("counts problems, like the list the user picked from", () => {
    expect(resultByProblem(of(r("web", "done"), r("api", "done"), r("db", "done")), problems).counts).toEqual({ done: 2, skipped: 0, failed: 0 });
  });

  it("one service that didn't make it makes the problem incomplete, and is named", () => {
    const { counts, results } = resultByProblem(of(r("web", "done"), r("api", "failed", "Database busy"), r("db", "skipped", "Already accepted")), problems);
    expect(counts).toEqual({ done: 0, skipped: 1, failed: 1 });
    expect(results[0]).toMatchObject({ name: "RP-I004 in acme/shop:1 (2 services)", status: "failed", reason: "shop/api: Database busy" });
    expect(results[1]).toMatchObject({ name: "RP-I004 on shop/db", status: "skipped", reason: "Already accepted" });
  });
});
