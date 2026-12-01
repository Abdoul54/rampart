import { isIPv6 } from "node:net";

export interface LimiterDecision {
  record: boolean;
  /** Events dropped for this key since its last recorded row. */
  suppressed: number;
}

/** Group IPv6 clients by /64, like Better Auth's rate limiter: one host often owns a whole /64. */
export function limiterKey(ip: string | null): string {
  if (!ip) return "unknown";
  if (!isIPv6(ip)) return ip;
  const [head = "", tail = ""] = ip.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail ? tail.split(":") : [];
  const missing = 8 - headGroups.length - tailGroups.length;
  const groups = ip.includes("::")
    ? [...headGroups, ...Array<string>(Math.max(missing, 0)).fill("0"), ...tailGroups]
    : headGroups;
  return `${groups
    .slice(0, 4)
    .map((g) => g.padStart(4, "0"))
    .join(":")
    .toLowerCase()}::/64`;
}

/**
 * Caps audit rows for unauthenticated failures at one per key per window, so
 * anonymous traffic cannot flood audit_log. Dropped events are counted and
 * reported on the next row written for that key. In-memory: Bulkhead runs as
 * a single process.
 */
export class UnauthenticatedAuditLimiter {
  private readonly entries = new Map<string, { windowStart: number; suppressed: number }>();
  private saturationWarnedAt = 0;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(opts: { windowMs?: number; maxKeys?: number; now?: () => number } = {}) {
    this.windowMs = opts.windowMs ?? 60_000;
    this.maxKeys = opts.maxKeys ?? 10_000;
    this.now = opts.now ?? Date.now;
  }

  check(ip: string | null): LimiterDecision {
    const key = limiterKey(ip);
    const now = this.now();
    const entry = this.entries.get(key);

    if (entry && now - entry.windowStart < this.windowMs) {
      entry.suppressed += 1;
      return { record: false, suppressed: 0 };
    }

    if (!entry && this.entries.size >= this.maxKeys) {
      this.prune(now);
      if (this.entries.size >= this.maxKeys) {
        if (now - this.saturationWarnedAt >= this.windowMs) {
          this.saturationWarnedAt = now;
          console.warn(
            `[audit] unauthenticated-failure limiter is tracking ${this.maxKeys} sources; dropping rows for new sources this window`,
          );
        }
        return { record: false, suppressed: 0 };
      }
    }

    this.entries.set(key, { windowStart: now, suppressed: 0 });
    return { record: true, suppressed: entry?.suppressed ?? 0 };
  }

  private prune(now: number): void {
    for (const [key, value] of this.entries) {
      if (now - value.windowStart >= this.windowMs) this.entries.delete(key);
    }
  }
}
