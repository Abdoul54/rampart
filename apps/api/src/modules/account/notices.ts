import { and, type Db, eq, isNull, schema } from "@rampart/db";
import { can, type RoleAssignment, type TwoFactorState, type UserNotice } from "@rampart/shared";

/** What a user is recommended until they turn 2FA on or say no, once. */
const RECOMMENDATIONS = ["2fa_step", "2fa_account"] as const satisfies readonly UserNotice[];

/** One-time notes per user: which ones to show, and never again once dismissed. */
export class UserNotices {
  readonly #db: Db;
  readonly #now: () => Date;

  constructor(deps: { db: Db; now?: () => Date }) {
    this.#db = deps.db;
    this.#now = deps.now ?? (() => new Date());
  }

  /** Notes to show this user now. (The checklist asks for its own, `2fa_step`, with dismissed().) */
  open(userId: string, roles: readonly RoleAssignment[], twoFactor: TwoFactorState): UserNotice[] {
    const out: UserNotice[] = [];
    // Not to someone who has 2FA, must have it (a banner says so), or said no.
    if (!twoFactor.enabled && !twoFactor.required && !this.dismissed(userId, "2fa_account")) out.push("2fa_account");
    // Only the 0.8 migration creates this one, for the admins of that install.
    const optional = this.#row(userId, "2fa_optional");
    if (optional && !optional.dismissedAt && can(roles, "users:manage")) out.push("2fa_optional");
    return out;
  }

  dismissed(userId: string, notice: UserNotice): boolean {
    return Boolean(this.#row(userId, notice)?.dismissedAt);
  }

  /** Idempotent: the first dismissal is kept. */
  dismiss(userId: string, notice: UserNotice): void {
    const now = this.#now();
    this.#db
      .insert(schema.userNotices)
      .values({ userId, notice, createdAt: now, dismissedAt: now })
      .onConflictDoUpdate({
        target: [schema.userNotices.userId, schema.userNotices.notice],
        set: { dismissedAt: now },
        setWhere: isNull(schema.userNotices.dismissedAt),
      })
      .run();
  }

  /** They turned 2FA on: nothing left to recommend, even if they turn it off later. */
  twoFactorEnabled(userId: string): void {
    for (const notice of RECOMMENDATIONS) this.dismiss(userId, notice);
  }

  /** An admin changed the requirement: they all know it's a choice. */
  requirementChanged(): void {
    this.#db
      .update(schema.userNotices)
      .set({ dismissedAt: this.#now() })
      .where(and(eq(schema.userNotices.notice, "2fa_optional"), isNull(schema.userNotices.dismissedAt)))
      .run();
  }

  #row(userId: string, notice: UserNotice) {
    return this.#db
      .select({ dismissedAt: schema.userNotices.dismissedAt })
      .from(schema.userNotices)
      .where(and(eq(schema.userNotices.userId, userId), eq(schema.userNotices.notice, notice)))
      .get();
  }
}
