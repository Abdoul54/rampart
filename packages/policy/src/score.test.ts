import { describe, expect, it } from "vitest";
import { environmentScore, gradeOf, PENALTIES, scoreFindings } from "./score.ts";

describe("scoring", () => {
  it("subtracts weighted penalties and floors at 0", () => {
    expect(PENALTIES).toEqual({ critical: 25, high: 10, medium: 4, low: 1 });
    expect(scoreFindings([])).toEqual({ score: 100, grade: "A", penalty: 0, counts: { critical: 0, high: 0, medium: 0, low: 0 } });
    expect(scoreFindings(["critical", "high", "medium", "low"])).toMatchObject({ score: 60, grade: "D", penalty: 40 });
    expect(scoreFindings(["critical", "critical", "critical", "critical", "critical"])).toMatchObject({ score: 0, grade: "F", penalty: 125 });
  });

  it("grades A to F at 90/80/70/60", () => {
    expect([100, 90, 89, 80, 79, 70, 69, 60, 59, 0].map(gradeOf)).toEqual(["A", "A", "B", "B", "C", "C", "D", "D", "F", "F"]);
  });

  it("averages subjects for the environment, and an open critical caps the grade at D", () => {
    // Ten typical services (root 4 + memory 4 + cpu 1 + healthcheck 1 + rootfs 1 = 11): the sum would be 0.
    const typical = ["medium", "medium", "low", "low", "low"] as const;
    expect(environmentScore(Array.from({ length: 10 }, () => typical))).toMatchObject({ score: 89, grade: "B", cappedByCritical: false, subjects: 10 });

    const withCritical = environmentScore([[], [], [], ["critical"]]);
    expect(withCritical).toMatchObject({ score: 94, uncappedGrade: "A", grade: "D", cappedByCritical: true });
    expect(environmentScore([["critical", "critical", "critical"]])).toMatchObject({ score: 25, grade: "F", cappedByCritical: false });
    expect(environmentScore([])).toMatchObject({ score: 100, grade: "A", subjects: 0 });
  });
});
