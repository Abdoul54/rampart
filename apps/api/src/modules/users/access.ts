import { type Db, eq, isNotNull, schema } from "@rampart/db";
import { type Require2fa, type RoleAssignment, TWO_FACTOR_GRACE_MS, twoFactorRequiredFor, type TwoFactorState } from "@rampart/shared";
import { loadRoleAssignments } from "../../lib/session.ts";
import type { SettingsService } from "../settings/service.ts";

const ACTIVITY_WRITE_EVERY_MS = 60_000;

/**
 * Per-request account checks that Better Auth doesn't know about:
 * - disabled users have no session (their sessions are also deleted when
 *   they're disabled; this covers anything that slips through);
 * - the "require 2FA" setting (off by default; admins or everyone): whoever it
 *   applies to and has no 2FA gets a grace period that starts the first time
 *   the requirement applies to them, then is blocked from everything except
 *   enrolling (see requireAuth/requirePermission and the socket registry);
 * - last activity, written at most once a minute per session.
 */
export class UserAccess {
  readonly #db: Db;
  readonly #settings: SettingsService;
  readonly #now: () => Date;
  readonly #lastWrite = new Map<string, number>();

  constructor(deps: { db: Db; settings: SettingsService; now?: () => Date }) {
    this.#db = deps.db;
    this.#settings = deps.settings;
    this.#now = deps.now ?? (() => new Date());
  }

  /** Null when the user may not have a session at all (missing or disabled). */
  resolve(userId: string, roles: readonly RoleAssignment[]): { twoFactor: TwoFactorState } | null {
    const row = this.#db
      .select({
        twoFactorEnabled: schema.users.twoFactorEnabled,
        disabledAt: schema.users.disabledAt,
        graceUntil: schema.users.twoFactorGraceUntil,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .get();
    if (!row || row.disabledAt) return null;
    return { twoFactor: this.#twoFactor(userId, row, roles) };
  }

  #twoFactor(
    userId: string,
    row: { twoFactorEnabled: boolean | null; graceUntil: Date | null },
    roles: readonly RoleAssignment[],
  ): TwoFactorState {
    const enabled = Boolean(row.twoFactorEnabled);
    const required = this.requires(roles);
    const pending = required && !enabled;
    const now = this.#now();
    let graceUntil = row.graceUntil;
    if (pending && !graceUntil) {
      graceUntil = new Date(now.getTime() + TWO_FACTOR_GRACE_MS);
      this.#db.update(schema.users).set({ twoFactorGraceUntil: graceUntil }).where(eq(schema.users.id, userId)).run();
    } else if (!pending && graceUntil) {
      // Enrolled, or no longer required: a later requirement starts a fresh grace period.
      graceUntil = null;
      this.#db.update(schema.users).set({ twoFactorGraceUntil: null }).where(eq(schema.users.id, userId)).run();
    }
    return {
      enabled,
      required,
      enrolBy: pending && graceUntil ? graceUntil.toISOString() : null,
      blocked: Boolean(pending && graceUntil && now.getTime() >= graceUntil.getTime()),
    };
  }

  /** Must someone with these grants use 2FA? */
  requires(roles: readonly RoleAssignment[]): boolean {
    return twoFactorRequiredFor(this.#settings.get("security.require_2fa"), roles);
  }

  /** For open sockets: may this user still use anything (enabled, not blocked on 2FA)? */
  allowed(userId: string): boolean {
    const access = this.resolve(userId, loadRoleAssignments(this.#db, userId));
    return Boolean(access && !access.twoFactor.blocked);
  }

  /**
   * "Require 2FA" changed: whoever it newly applies to starts a fresh grace
   * period. Someone it already applied to keeps their deadline.
   */
  requirementChanged(before: Require2fa): void {
    const after = this.#settings.get("security.require_2fa");
    const waiting = this.#db.select({ id: schema.users.id }).from(schema.users).where(isNotNull(schema.users.twoFactorGraceUntil)).all();
    for (const { id } of waiting) {
      const roles = loadRoleAssignments(this.#db, id);
      if (twoFactorRequiredFor(before, roles) && twoFactorRequiredFor(after, roles)) continue;
      this.#db.update(schema.users).set({ twoFactorGraceUntil: null }).where(eq(schema.users.id, id)).run();
    }
  }

  touch(sessionId: string, userId: string): void {
    const now = this.#now();
    const last = this.#lastWrite.get(sessionId);
    if (last !== undefined && now.getTime() - last < ACTIVITY_WRITE_EVERY_MS) return;
    if (this.#lastWrite.size > 10_000) this.#lastWrite.clear();
    this.#lastWrite.set(sessionId, now.getTime());
    try {
      this.#db
        .insert(schema.sessionActivity)
        .values({ sessionId, lastActiveAt: now })
        .onConflictDoUpdate({ target: schema.sessionActivity.sessionId, set: { lastActiveAt: now } })
        .run();
      this.#db.update(schema.users).set({ lastActiveAt: now }).where(eq(schema.users.id, userId)).run();
    } catch {
      // The session was deleted mid-request (FK): nothing to record.
    }
  }
}
