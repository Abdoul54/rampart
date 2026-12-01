import { existsSync, readFileSync } from "node:fs";

/**
 * Bulkhead's own container id when it runs inside Docker, else null. A
 * fallback for the `bulkhead.self=true` label, in case someone drops it.
 * Reads /proc/self/mountinfo, which shows /var/lib/docker/containers/<id>/...
 * for the hostname/hosts/resolv.conf bind mounts.
 */
export function detectSelfContainerId(): string | null {
  if (!existsSync("/.dockerenv")) return null;
  try {
    const match = /\/containers\/([0-9a-f]{64})\//.exec(readFileSync("/proc/self/mountinfo", "utf8"));
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}
