import type { ScannerStatus } from "@rampart/shared";
import type { Activity } from "./activity";

/** Those that wait their turn. Waiting for an agent isn't work going on, and it can take days: Vulnerabilities and Settings, Scanner list those. */
export const queuedNow = (q: ScannerStatus["queue"]) => q.queued.filter((s) => s.waitingFor === null);

export function scanActivity(envId: string, q: ScannerStatus["queue"]): Activity | null {
  const queued = queuedNow(q);
  const total = q.running.length + queued.length;
  if (total === 0) return null;
  const first = q.running[0] ?? null;
  const more = total - (first ? 1 : 0);
  return {
    key: "scans",
    state: "running",
    verb: first ? "Scanning" : "Waiting to scan",
    // Untagged images have no ref: their short id.
    target: first ? (first.imageRef ?? first.imageId.slice(7, 19)) : null,
    detail: first ? (more > 0 ? `${more} more queued` : null) : `${queued.length} ${queued.length === 1 ? "image" : "images"} queued`,
    href: `/env/${envId}/vulnerabilities`,
    output: null,
  };
}

/** Nothing runs any more: done, unless the agent went away and the rest waits for it. */
export function scansFinished(before: Activity, q: ScannerStatus["queue"] | undefined): Activity | null {
  if (q?.queued.length) return null;
  return { ...before, state: "succeeded", verb: "Scans finished", target: null, detail: null };
}
