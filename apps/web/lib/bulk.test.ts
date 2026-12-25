import type { BulkCounts } from "@rampart/shared";
import { describe, expect, it } from "vitest";
import { bulkOutcome, bulkPill, bulkProgress, inFlightIds, partition, selectedText } from "./bulk";

const counts = (done: number, skipped = 0, failed = 0): BulkCounts => ({ done, skipped, failed });

describe("bulkOutcome", () => {
  it("says what was done when everything was", () => {
    expect(bulkOutcome("containers.stop", counts(5))).toEqual({ type: "success", title: "Stopped 5 containers", description: null });
    expect(bulkOutcome("volumes.remove", counts(1))).toEqual({ type: "success", title: "Removed 1 volume", description: null });
  });

  it("has words for scans taken out of the queue", () => {
    expect(bulkOutcome("scans.cancel", counts(2)).title).toBe("Cancelled 2 scans");
    expect(bulkOutcome("scans.cancel", counts(0, 1))).toEqual({ type: "warning", title: "No scans cancelled", description: "1 skipped" });
  });

  it("never lets a partial result read as a complete one", () => {
    expect(bulkOutcome("containers.restart", counts(3, 1, 1))).toEqual({
      type: "warning",
      title: "Restarted 3 of 5 containers",
      description: "1 skipped, 1 failed",
    });
  });

  it("says so when nothing was done", () => {
    expect(bulkOutcome("images.remove", counts(0, 2))).toEqual({ type: "warning", title: "No images removed", description: "2 skipped" });
    expect(bulkOutcome("networks.remove", counts(0, 0, 3))).toEqual({ type: "error", title: "No networks removed", description: "3 failed" });
  });

  it("counts what an interrupted action never got to", () => {
    expect(bulkOutcome("containers.stop", counts(3), 8)).toEqual({ type: "warning", title: "Stopped 3 of 8 containers", description: "5 not reached" });
    expect(bulkOutcome("containers.stop", counts(0, 1), 4)).toEqual({ type: "warning", title: "No containers stopped", description: "1 skipped, 3 not reached" });
  });

  it("covers findings and users, which aren't jobs", () => {
    expect(bulkOutcome("findings.accept", counts(4)).title).toBe("Accepted the risk of 4 findings");
    expect(bulkOutcome("users.disable", counts(1, 1)).title).toBe("Disabled 1 of 2 users");
  });
});

describe("selectedText", () => {
  it("says how many of the rows shown are selected", () => {
    expect(selectedText("containers", 2, 4)).toBe("2 of 4 containers selected.");
    expect(selectedText("users", 1, 1)).toBe("1 of 1 user selected.");
  });
});

describe("bulkProgress", () => {
  it("counts every item dealt with, whatever came of it", () => {
    expect(bulkProgress({ total: 8, counts: counts(3, 1, 1) })).toBe("5 of 8");
  });
});

describe("bulkPill", () => {
  const job = (status: "running" | "succeeded" | "failed", c: BulkCounts, total = 6) => ({ kind: "containers.stop" as const, status, counts: c, total });
  it("fits the Activity pill: the progress while it runs, then what came of it", () => {
    expect(bulkPill(job("running", counts(5)))).toBe("Stopping 5 of 6");
    expect(bulkPill(job("succeeded", counts(6)))).toBe("Stopped 6 containers");
    expect(bulkPill(job("failed", counts(4, 1, 1)))).toBe("Stopped 4 of 6");
    expect(bulkPill(job("succeeded", counts(0, 6)))).toBe("No containers stopped");
  });
});

describe("inFlightIds", () => {
  it("is the next few items without a result: the ones being worked on now", () => {
    const items = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id, name: id }));
    const results = [{ id: "a", name: "a", status: "done" as const, reason: null }, { id: "c", name: "c", status: "failed" as const, reason: "no" }];
    expect(inFlightIds(items, results, 3)).toEqual(["b", "d", "e"]);
  });
});

describe("partition", () => {
  it("splits a selection into what the action takes and what it leaves alone, with the reason", () => {
    const { takes, leaves } = partition([{ n: 1 }, { n: 2 }, { n: 3 }], (x) => (x.n === 2 ? "Even" : null));
    expect(takes).toEqual([{ n: 1 }, { n: 3 }]);
    expect(leaves).toEqual([{ item: { n: 2 }, reason: "Even" }]);
  });
});
