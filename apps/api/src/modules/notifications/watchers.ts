import { and, type Db, eq, gt, isNotNull, schema, verifyAuditChain } from "@rampart/db";
import type { NotificationFact } from "./facts.ts";

type Emit = (fact: NotificationFact) => void;

/** Offline checks in a row before an environment is reported offline (one blip isn't an outage). */
export const OFFLINE_AFTER_CHECKS = 2;

/**
 * Environment offline / back online, from the health monitor's checks. Only
 * an environment reported offline is reported back online. Memory only: a
 * restart starts counting again.
 */
export class EnvironmentWatch {
  readonly #emit: Emit;
  readonly #now: () => Date;
  readonly #state = new Map<string, { offline: number; reported: boolean; since: Date | null }>();

  constructor(deps: { emit: Emit; now?: () => Date }) {
    this.#emit = deps.emit;
    this.#now = deps.now ?? (() => new Date());
  }

  observe(envId: string, status: "online" | "offline", error: string | null): void {
    const s = this.#state.get(envId) ?? { offline: 0, reported: false, since: null };
    this.#state.set(envId, s);
    if (status === "offline") {
      s.offline += 1;
      s.since ??= this.#now();
      if (s.offline >= OFFLINE_AFTER_CHECKS && !s.reported) {
        s.reported = true;
        this.#emit({ type: "environment.offline", envId, error, since: s.since });
      }
      return;
    }
    if (s.reported) this.#emit({ type: "environment.online", envId, downSince: s.since });
    s.offline = 0;
    s.reported = false;
    s.since = null;
  }

  forget(envId: string): void {
    this.#state.delete(envId);
  }
}

export const FAILED_LOGIN_LIMIT = 5;
export const FAILED_LOGIN_WINDOW_MS = 15 * 60_000;
const MAX_TRACKED = 10_000;
const RATE_LIMITED_PATHS = new Set(["/api/auth/sign-in/email", "/api/auth/two-factor/verify-totp", "/api/auth/two-factor/verify-backup-code"]);

/**
 * Repeated failed sign-ins on one account (five within 15 minutes), sign-in
 * rate-limit hits, and two-factor lockouts. Counted here, from the sign-in
 * flow itself, not from audit rows (the audit log caps unauthenticated
 * failures per IP, which would hide most of them).
 */
export class FailedLoginWatch {
  readonly #db: Db;
  readonly #emit: Emit;
  readonly #now: () => Date;
  readonly #failures = new Map<string, { at: number; ip: string | null }[]>();
  readonly #reported = new Map<string, number>();
  readonly #locks = new Set<string>();

  constructor(deps: { db: Db; emit: Emit; now?: () => Date }) {
    this.#db = deps.db;
    this.#emit = deps.emit;
    this.#now = deps.now ?? (() => new Date());
  }

  signInFailed(info: { email: string | null; ip: string | null }): void {
    const email = info.email?.trim().toLowerCase();
    if (!email) return;
    // Only real accounts: a spray of made-up addresses isn't "one account" each.
    const user = this.#db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email)).get();
    if (!user) return;
    const now = this.#now().getTime();
    const list = (this.#failures.get(email) ?? []).filter((f) => now - f.at < FAILED_LOGIN_WINDOW_MS);
    list.push({ at: now, ip: info.ip });
    this.#failures.delete(email);
    this.#failures.set(email, list);
    if (this.#failures.size > MAX_TRACKED) {
      const oldest = this.#failures.keys().next().value;
      if (oldest !== undefined) this.#failures.delete(oldest);
    }
    const reportedAt = this.#reported.get(email);
    if (list.length >= FAILED_LOGIN_LIMIT && (reportedAt === undefined || now - reportedAt >= FAILED_LOGIN_WINDOW_MS)) {
      this.#reported.set(email, now);
      const ips = [...new Set(list.map((f) => f.ip ?? "unknown"))].slice(0, 10);
      this.#emit({ type: "security.failed_logins", kind: "failures", email, count: list.length, windowMinutes: FAILED_LOGIN_WINDOW_MS / 60_000, ips });
    }
  }

  rateLimited(info: { path: string; ip: string | null }): void {
    if (!RATE_LIMITED_PATHS.has(info.path)) return;
    this.#emit({ type: "security.failed_logins", kind: "rate_limited", ip: info.ip, path: info.path });
  }

  /** After a wrong 2FA code: report accounts Better Auth has just locked. */
  twoFactorFailed(): void {
    const now = this.#now();
    const locked = this.#db
      .select({ userId: schema.twoFactors.userId, until: schema.twoFactors.lockedUntil })
      .from(schema.twoFactors)
      .where(and(isNotNull(schema.twoFactors.lockedUntil), gt(schema.twoFactors.lockedUntil, now)))
      .all();
    for (const l of locked) {
      if (!l.until) continue;
      const key = `${l.userId}:${l.until.getTime()}`;
      if (this.#locks.has(key)) continue;
      this.#locks.add(key);
      if (this.#locks.size > MAX_TRACKED) this.#locks.clear();
      this.#emit({ type: "security.failed_logins", kind: "2fa_locked", userId: l.userId, until: l.until });
    }
  }
}

export const AUDIT_VERIFY_INTERVAL_MS = 6 * 3_600_000;

/** Verifies the audit chain every 6 hours (first run 5 minutes after start). */
export class AuditWatch {
  readonly #db: Db;
  readonly #emit: Emit;
  readonly #log: (m: string) => void;
  #timers: NodeJS.Timeout[] = [];

  constructor(deps: { db: Db; emit: Emit; log?: (m: string) => void }) {
    this.#db = deps.db;
    this.#emit = deps.emit;
    this.#log = deps.log ?? ((m) => console.log(m));
  }

  start(opts: { firstDelayMs?: number; intervalMs?: number } = {}): void {
    const first = setTimeout(() => void this.check(), opts.firstDelayMs ?? 5 * 60_000);
    const every = setInterval(() => void this.check(), opts.intervalMs ?? AUDIT_VERIFY_INTERVAL_MS);
    first.unref();
    every.unref();
    this.#timers = [first, every];
  }

  stop(): void {
    for (const t of this.#timers) clearTimeout(t);
    this.#timers = [];
  }

  async check(): Promise<void> {
    try {
      const result = await verifyAuditChain(this.#db);
      if (!result.ok) {
        this.#log(`[audit] chain verification failed at ${result.brokenAt.seq ?? "?"} (${result.brokenAt.reason})`);
        this.#emit({ type: "audit.chain_failed", rows: result.rows, brokenAt: result.brokenAt, trigger: "scheduled" });
      }
    } catch (error) {
      this.#log(`[audit] chain verification couldn't run: ${(error as Error).message}`);
    }
  }
}
