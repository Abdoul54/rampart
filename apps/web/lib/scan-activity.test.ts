import type { ScannerStatus } from "@rampart/shared";
import { describe, expect, it } from "vitest";
import { scanActivity, scansFinished } from "./scan-activity";

type Queue = ScannerStatus["queue"];
const running = (imageRef: string): Queue["running"][number] => ({ scanId: imageRef, imageId: `sha256:${"a".repeat(64)}`, imageRef, trigger: "manual", startedAt: "2026-12-24T10:00:00.000Z" });
const queued = (imageRef: string, waitingFor: string | null = null): Queue["queued"][number] => ({ scanId: imageRef, imageId: `sha256:${"b".repeat(64)}`, imageRef, trigger: "manual", waitingFor });

describe("scans in the Activity island", () => {
  it("shows the one that runs and how many come after it", () => {
    expect(scanActivity("env", { running: [running("nginx:1.27")], queued: [queued("redis:8"), queued("app:1")] })).toMatchObject({ verb: "Scanning", target: "nginx:1.27", detail: "2 more queued" });
    expect(scanActivity("env", { running: [], queued: [queued("redis:8")] })).toMatchObject({ verb: "Waiting to scan", detail: "1 image queued" });
  });

  it("leaves out scans that wait for an agent: that can take days, and nothing is happening", () => {
    expect(scanActivity("env", { running: [], queued: [queued("app:1", "edge"), queued("app:2", "edge")] })).toBeNull();
    expect(scanActivity("env", { running: [running("nginx:1.27")], queued: [queued("app:1", "edge")] })).toMatchObject({ detail: null });
  });

  it("doesn't call them finished when the agent goes away", () => {
    const before = scanActivity("env", { running: [running("app:1")], queued: [] });
    expect(scansFinished(before!, { running: [], queued: [queued("app:1", "edge")] })).toBeNull();
    expect(scansFinished(before!, { running: [], queued: [] })).toMatchObject({ verb: "Scans finished", state: "succeeded" });
  });
});
