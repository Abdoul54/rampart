import { describe, expect, it } from "vitest";
import { countGroups, type FindingStatus, groupFindings, groupSubject, imageUsers } from "@rampart/shared";

type F = { id: string; ruleId: string; status: FindingStatus; severity: "critical" | "high" | "medium" | "low"; targetType: "service" | "container"; imageId: string | null };
const f = (id: string, patch: Partial<F> = {}): F => ({ id, ruleId: "RP-I004", status: "open", severity: "critical", targetType: "service", imageId: "sha256:a", ...patch });

describe("groupFindings", () => {
  it("one group per rule and image, in the order of its first finding", () => {
    const groups = groupFindings([f("1"), f("2", { ruleId: "RP-C001", imageId: null }), f("3"), f("4", { imageId: "sha256:b" }), f("5", { ruleId: "RP-I001" })]);
    expect(groups.map((g) => g.members.map((m) => m.id))).toEqual([["1", "3"], ["2"], ["4"], ["5"]]);
    expect(new Set(groups.map((g) => g.key)).size).toBe(4);
  });

  it("a finding without an image is always its own, even for the same rule (all of them right after an upgrade)", () => {
    expect(groupFindings([f("1", { imageId: null }), f("2", { imageId: null })])).toHaveLength(2);
  });

  it("open and accepted go together; services that moved off the image don't", () => {
    const groups = groupFindings([f("1"), f("2", { status: "accepted" }), f("3", { status: "fixed" }), f("4", { status: "fixed" }), f("5", { status: "removed" })]);
    expect(groups.map((g) => g.members.map((m) => m.id))).toEqual([["1", "2"], ["3", "4"], ["5"]]);
  });

  it("counts a problem once", () => {
    expect(countGroups([f("1"), f("2"), f("3"), f("4", { ruleId: "RP-C001", severity: "high", imageId: null })])).toEqual({ critical: 1, high: 1, medium: 0, low: 0 });
  });

  it("says who uses the image", () => {
    expect(imageUsers([f("1")])).toBe("1 service");
    expect(imageUsers([f("1"), f("2")])).toBe("2 services");
    expect(imageUsers([f("1", { targetType: "container" }), f("2", { targetType: "container" })])).toBe("2 containers");
    expect(imageUsers([f("1"), f("2"), f("3", { targetType: "container" })])).toBe("2 services, 1 container");
  });

  it("names a group by its image, one finding by its service", () => {
    const named = (subject: string, imageRef: string | null) => ({ ...f(subject, { imageId: `sha256:${"ab".repeat(32)}` }), subject, imageRef });
    expect(groupSubject([named("shop/web", "nginx:1.27")])).toBe("shop/web");
    expect(groupSubject([named("shop/web", "nginx:1.27"), named("shop/api", "nginx:stable")])).toBe("nginx:1.27 (2 services)");
    // Run by its id: short, as Docker shows it.
    expect(groupSubject([named("shop/web", `sha256:${"ab".repeat(32)}`), named("shop/api", null)])).toBe("abababababab (2 services)");
    expect(groupSubject([named("shop/web", null), named("shop/api", null)])).toBe("abababababab (2 services)");
  });
});
