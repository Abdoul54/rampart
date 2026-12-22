import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, type Db, desc, eq, gt, inArray, isNull, lte, schema, sql } from "@rampart/db";
import type { UserLinkKind, UserLinkRow } from "@rampart/db";
import {
  type BulkItem,
  type BulkResult,
  type CreatedLink,
  effectivePermissions,
  type Grant,
  type GrantInput,
  globalPermissions,
  type InviteUserInput,
  type LinkPreview,
  type Role,
  type RoleAssignment,
  type SessionView,
  type TwoFactorState,
  type UserDetail,
  type UserLinkInfo,
  USER_LINK_TTL_MS,
  type UserStatus,
  type UserSummary,
} from "@rampart/shared";
import type { Auth } from "../../lib/auth.ts";
import { AppError, errors } from "../../lib/errors.ts";
import type { NotificationFact } from "../notifications/facts.ts";
import type { SocketRegistry } from "../../lib/ws/registry.ts";
import { writeAuditInTransaction } from "../audit/service.ts";
import { type BulkActor, bulkNow } from "../bulk/items.ts";
import type { UserAccess } from "./access.ts";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DbLike = Db | Tx;

export interface Actor {
  id: string;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const LINK_PATH: Record<UserLinkKind, string> = { invite: "/invite", password_reset: "/reset-password" };

export const linkInvalid = (message = "This link is not valid. Ask an admin for a new one.") =>
  new AppError(400, "link_invalid", message);

/**
 * Users, role grants, one-time links, sessions and 2FA resets.
 *
 * Every change that can remove admin access runs in an IMMEDIATE transaction
 * that re-counts the enabled global admins afterwards and rolls back if none
 * would be left (last-admin protection). Changes that reduce access then
 * re-check the user's open sockets right away.
 */
export class UsersService {
  readonly #db: Db;
  readonly #auth: Auth;
  readonly #sockets: SocketRegistry;
  readonly #access: UserAccess;
  readonly #now: () => Date;
  #sweepTimer: NodeJS.Timeout | undefined;
  /** Admin grants, 2FA resets, disabled accounts (security notifications). */
  notify: (fact: NotificationFact) => void = () => {};

  constructor(deps: { db: Db; auth: Auth; sockets: SocketRegistry; access: UserAccess; now?: () => Date }) {
    this.#db = deps.db;
    this.#auth = deps.auth;
    this.#sockets = deps.sockets;
    this.#access = deps.access;
    this.#now = deps.now ?? (() => new Date());
  }

  // ------------------------------------------------------------------ reads

  list(): UserSummary[] {
    const users = this.#db.select().from(schema.users).orderBy(sql`lower(${schema.users.name})`).all();
    const grants = this.#grantRows();
    const withPassword = this.#withPassword();
    const pending = this.#pendingLinks();
    return users.map((u) => this.#summary(u, grants.get(u.id) ?? [], withPassword.has(u.id), pending.get(u.id) ?? null));
  }

  get(id: string): UserDetail {
    const user = this.#requireUser(id);
    const grantRows = this.#grantRows(id).get(id) ?? [];
    const pending = this.#pendingLinks(id).get(id) ?? null;
    const summary = this.#summary(user, grantRows, this.#withPassword(id).has(id), pending);
    const roles: RoleAssignment[] = grantRows.map((g) => ({ role: g.role, environmentId: g.environmentId }));
    const envs = this.#db.select({ id: schema.environments.id, name: schema.environments.name }).from(schema.environments).orderBy(schema.environments.name).all();
    const names = this.#names([...grantRows.map((g) => g.createdBy), pending?.createdBy, user.disabledBy]);
    return {
      ...summary,
      grantsDetail: grantRows.map(
        (g): Grant => ({
          id: g.id,
          role: g.role,
          environmentId: g.environmentId,
          environmentName: g.environmentName,
          createdAt: g.createdAt.toISOString(),
          createdBy: g.createdBy ? { id: g.createdBy, name: names.get(g.createdBy) ?? "Deleted user" } : null,
        }),
      ),
      twoFactor: this.#twoFactorView(user, roles),
      pendingLink: pending ? this.#linkInfo(pending, names) : null,
      globalPermissions: globalPermissions(roles),
      effective: effectivePermissions(roles, envs),
      disabledBy: user.disabledBy ? { id: user.disabledBy, name: names.get(user.disabledBy) ?? "Deleted user" } : null,
    };
  }

  #twoFactorView(user: typeof schema.users.$inferSelect, roles: RoleAssignment[]): TwoFactorState {
    // Read-only view for admins (doesn't start a grace period).
    const enabled = Boolean(user.twoFactorEnabled);
    const required = this.#access.requires(roles);
    const pending = required && !enabled;
    const graceUntil = user.twoFactorGraceUntil;
    return {
      enabled,
      required,
      enrolBy: pending && graceUntil ? graceUntil.toISOString() : null,
      blocked: Boolean(pending && graceUntil && this.#now().getTime() >= graceUntil.getTime()),
    };
  }

  #summary(
    u: typeof schema.users.$inferSelect,
    grants: GrantRow[],
    hasPassword: boolean,
    pending: UserLinkRow | null,
  ): UserSummary {
    let status: UserStatus = "active";
    if (u.disabledAt) status = "disabled";
    else if (!hasPassword) status = pending?.kind === "invite" ? "invited" : "invite_expired";
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      status,
      grants: grants.map((g) => ({ role: g.role, environmentId: g.environmentId, environmentName: g.environmentName })),
      twoFactorEnabled: Boolean(u.twoFactorEnabled),
      lastActiveAt: iso(u.lastActiveAt),
      createdAt: u.createdAt.toISOString(),
      disabledAt: iso(u.disabledAt),
    };
  }

  #requireUser(id: string, db: DbLike = this.#db) {
    const user = db.select().from(schema.users).where(eq(schema.users.id, id)).get();
    if (!user) throw errors.notFound("User not found");
    return user;
  }

  #grantRows(userId?: string): Map<string, GrantRow[]> {
    const rows = this.#db
      .select({
        id: schema.userRoles.id,
        userId: schema.userRoles.userId,
        role: schema.userRoles.roleId,
        environmentId: schema.userRoles.environmentId,
        environmentName: schema.environments.name,
        createdAt: schema.userRoles.createdAt,
        createdBy: schema.userRoles.createdBy,
      })
      .from(schema.userRoles)
      .leftJoin(schema.environments, eq(schema.environments.id, schema.userRoles.environmentId))
      .where(userId ? eq(schema.userRoles.userId, userId) : undefined)
      .orderBy(schema.userRoles.createdAt)
      .all();
    const out = new Map<string, GrantRow[]>();
    const rank: Record<Role, number> = { admin: 0, operator: 1, viewer: 2 };
    for (const r of rows) out.set(r.userId, [...(out.get(r.userId) ?? []), { ...r, environmentName: r.environmentName ?? null }]);
    for (const list of out.values()) list.sort((a, b) => rank[a.role] - rank[b.role] || Number(a.environmentId !== null) - Number(b.environmentId !== null));
    return out;
  }

  #withPassword(userId?: string): Set<string> {
    return new Set(
      this.#db
        .select({ userId: schema.accounts.userId })
        .from(schema.accounts)
        .where(and(eq(schema.accounts.providerId, "credential"), sql`${schema.accounts.password} is not null`, userId ? eq(schema.accounts.userId, userId) : undefined))
        .all()
        .map((r) => r.userId),
    );
  }

  /** Usable links (unused, unrevoked, unexpired), newest per user. */
  #pendingLinks(userId?: string): Map<string, UserLinkRow> {
    const rows = this.#db
      .select()
      .from(schema.userLinks)
      .where(and(isNull(schema.userLinks.usedAt), isNull(schema.userLinks.revokedAt), gt(schema.userLinks.expiresAt, this.#now()), userId ? eq(schema.userLinks.userId, userId) : undefined))
      .orderBy(desc(schema.userLinks.createdAt))
      .all();
    const out = new Map<string, UserLinkRow>();
    for (const r of rows) if (!out.has(r.userId)) out.set(r.userId, r);
    return out;
  }

  #linkInfo(row: UserLinkRow, names: Map<string, string>): UserLinkInfo {
    return {
      kind: row.kind,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      createdBy: row.createdBy ? { id: row.createdBy, name: names.get(row.createdBy) ?? "Deleted user" } : null,
    };
  }

  #names(ids: (string | null | undefined)[]): Map<string, string> {
    const want = [...new Set(ids.filter((i): i is string => Boolean(i)))];
    if (!want.length) return new Map();
    return new Map(this.#db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, want)).all().map((u) => [u.id, u.name]));
  }

  // ------------------------------------------------------- last-admin guard

  /** Enabled users with a global admin grant who can sign in (have a password). */
  #countAdmins(db: DbLike): number {
    const row = db.get<{ n: number }>(sql`
      select count(distinct u.id) as n
      from users u
      join user_roles r on r.user_id = u.id and r.role_id = 'admin' and r.environment_id is null
      where u.disabled_at is null
        and exists (select 1 from accounts a where a.user_id = u.id and a.provider_id = 'credential' and a.password is not null)`);
    return row?.n ?? 0;
  }

  /**
   * Run `change` in an IMMEDIATE transaction; roll it back if it leaves no
   * enabled global admin (when there was one before). Covers every path:
   * disable, removing or changing a global admin grant, demoting yourself.
   */
  #keepingAnAdmin<T>(change: (tx: Tx) => T): T {
    return this.#db.transaction(
      (tx) => {
        const before = this.#countAdmins(tx);
        const result = change(tx);
        if (before > 0 && this.#countAdmins(tx) === 0) {
          throw errors.conflict("This would leave no enabled admin. Make someone else an admin first.");
        }
        return result;
      },
      { behavior: "immediate" },
    );
  }

  // ---------------------------------------------------------------- invites

  #validateGrants(grants: GrantInput[], db: DbLike = this.#db): GrantInput[] {
    const seen = new Set<string>();
    const out: GrantInput[] = [];
    for (const g of grants) {
      const key = `${g.role}\n${g.environmentId ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (g.environmentId && !db.select({ id: schema.environments.id }).from(schema.environments).where(eq(schema.environments.id, g.environmentId)).get()) {
        throw errors.badRequest("That environment doesn't exist");
      }
      out.push(g);
    }
    return out;
  }

  invite(actor: Actor, input: InviteUserInput): { user: UserSummary; link: CreatedLink } {
    const now = this.#now();
    const id = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const grants = this.#validateGrants(input.grants);
    this.#db.transaction(
      (tx) => {
        if (tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, input.email)).get()) {
          throw errors.conflict("A user with this email already exists");
        }
        tx.insert(schema.users).values({ id, name: input.name, email: input.email, emailVerified: true, createdAt: now, updatedAt: now }).run();
        for (const g of grants) {
          tx.insert(schema.userRoles).values({ id: randomUUID(), userId: id, roleId: g.role, environmentId: g.environmentId, createdAt: now, createdBy: actor.id }).run();
        }
        this.#insertLink(tx, { kind: "invite", userId: id, token, actor, now });
      },
      { behavior: "immediate" },
    );
    for (const g of grants) {
      if (g.role === "admin") this.notify({ type: "security.admin_grant", userId: id, environmentId: g.environmentId, actorId: actor.id || null, via: "invite" });
    }
    const user = this.list().find((u) => u.id === id);
    if (!user) throw new Error("Invited user vanished");
    return { user, link: { kind: "invite", path: `${LINK_PATH.invite}#${token}`, expiresAt: new Date(now.getTime() + USER_LINK_TTL_MS).toISOString() } };
  }

  #insertLink(tx: Tx, p: { kind: UserLinkKind; userId: string; token: string; actor: Actor; now: Date }): void {
    // One outstanding link per user: a new one replaces any earlier one.
    tx.update(schema.userLinks)
      .set({ revokedAt: p.now })
      .where(and(eq(schema.userLinks.userId, p.userId), isNull(schema.userLinks.usedAt), isNull(schema.userLinks.revokedAt)))
      .run();
    tx.insert(schema.userLinks)
      .values({
        id: randomUUID(),
        kind: p.kind,
        userId: p.userId,
        tokenHash: sha256(p.token),
        createdBy: p.actor.id,
        createdAt: p.now,
        expiresAt: new Date(p.now.getTime() + USER_LINK_TTL_MS),
      })
      .run();
  }

  /** A new invite link (no password yet) or a password reset link (active users). */
  createLink(actor: Actor, userId: string): CreatedLink {
    const now = this.#now();
    const token = randomBytes(32).toString("base64url");
    const kind = this.#db.transaction(
      (tx) => {
        const user = this.#requireUser(userId, tx);
        if (user.disabledAt) throw errors.conflict("Enable this user first");
        const kind: UserLinkKind = this.#withPasswordTx(tx, userId) ? "password_reset" : "invite";
        this.#insertLink(tx, { kind, userId, token, actor, now });
        return kind;
      },
      { behavior: "immediate" },
    );
    return { kind, path: `${LINK_PATH[kind]}#${token}`, expiresAt: new Date(now.getTime() + USER_LINK_TTL_MS).toISOString() };
  }

  #withPasswordTx(tx: DbLike, userId: string): boolean {
    return Boolean(
      tx
        .select({ id: schema.accounts.id })
        .from(schema.accounts)
        .where(and(eq(schema.accounts.userId, userId), eq(schema.accounts.providerId, "credential"), sql`${schema.accounts.password} is not null`))
        .get(),
    );
  }

  #findLink(token: string, db: DbLike = this.#db): { link: UserLinkRow; user: typeof schema.users.$inferSelect } {
    const link = db.select().from(schema.userLinks).where(eq(schema.userLinks.tokenHash, sha256(token))).get();
    if (!link || link.revokedAt || link.usedAt) throw linkInvalid();
    if (link.expiresAt.getTime() <= this.#now().getTime()) throw linkInvalid("This link has expired. Ask an admin for a new one.");
    const user = db.select().from(schema.users).where(eq(schema.users.id, link.userId)).get();
    if (!user || user.disabledAt) throw linkInvalid();
    return { link, user };
  }

  previewLink(token: string): LinkPreview {
    const { link, user } = this.#findLink(token);
    return { kind: link.kind, name: user.name, email: user.email, expiresAt: link.expiresAt.toISOString() };
  }

  /**
   * Use a link: set the password, mark the link used (single use, checked and
   * set in one IMMEDIATE transaction), and for a reset revoke every session.
   */
  async acceptLink(token: string, password: string): Promise<{ kind: UserLinkKind; userId: string; sessionsRevoked: number }> {
    // Fail fast before the (slow) hash; re-checked inside the transaction.
    this.#findLink(token);
    const hash = await (await this.#auth.$context).password.hash(password);
    const now = this.#now();
    const result = this.#db.transaction(
      (tx) => {
        const { link, user } = this.#findLink(token, tx);
        const used = tx
          .update(schema.userLinks)
          .set({ usedAt: now })
          .where(and(eq(schema.userLinks.id, link.id), isNull(schema.userLinks.usedAt), isNull(schema.userLinks.revokedAt)))
          .run();
        if (used.changes !== 1) throw linkInvalid();
        const updated = tx
          .update(schema.accounts)
          .set({ password: hash, updatedAt: now })
          .where(and(eq(schema.accounts.userId, user.id), eq(schema.accounts.providerId, "credential")))
          .run();
        if (updated.changes === 0) {
          tx.insert(schema.accounts)
            .values({ id: randomUUID(), accountId: user.id, providerId: "credential", userId: user.id, password: hash, createdAt: now, updatedAt: now })
            .run();
        }
        const revoked = tx.delete(schema.sessions).where(eq(schema.sessions.userId, user.id)).run();
        return { kind: link.kind, userId: user.id, sessionsRevoked: revoked.changes };
      },
      { behavior: "immediate" },
    );
    this.#sockets.revalidateUser(result.userId);
    return result;
  }

  /**
   * Record links that expired unused, once each (actor: system). Expiry
   * itself needs no write: links are checked against expiresAt on use.
   */
  sweepExpiredLinks(): number {
    const now = this.#now();
    const expired = this.#db
      .select()
      .from(schema.userLinks)
      .where(and(lte(schema.userLinks.expiresAt, now), isNull(schema.userLinks.usedAt), isNull(schema.userLinks.revokedAt), isNull(schema.userLinks.expiryRecordedAt)))
      .all();
    for (const link of expired) {
      this.#db.transaction(
        (tx) => {
          const claimed = tx
            .update(schema.userLinks)
            .set({ expiryRecordedAt: now })
            .where(and(eq(schema.userLinks.id, link.id), isNull(schema.userLinks.expiryRecordedAt)))
            .run();
          if (claimed.changes !== 1) return;
          writeAuditInTransaction(
            tx,
            {
              action: link.kind === "invite" ? "users.invite_expired" : "users.reset_link_expired",
              userId: null,
              targetType: "user",
              targetRef: link.userId,
              envId: null,
              ip: null,
              metadata: { actor: "system", outcome: "success", expiresAt: link.expiresAt.toISOString(), createdBy: link.createdBy },
            },
            now,
          );
        },
        { behavior: "immediate" },
      );
    }
    return expired.length;
  }

  startSweeper(intervalMs = 60 * 60 * 1000): void {
    if (this.#sweepTimer) return;
    const run = () => {
      try {
        this.sweepExpiredLinks();
      } catch (error) {
        console.error("[users] link expiry sweep failed", error);
      }
    };
    run();
    this.#sweepTimer = setInterval(run, intervalMs);
    this.#sweepTimer.unref();
  }

  stopSweeper(): void {
    clearInterval(this.#sweepTimer);
    this.#sweepTimer = undefined;
  }

  // ---------------------------------------------------------- enable/disable

  disable(actor: Actor, userId: string, confirm: string): { sessionsRevoked: number; linksRevoked: number } {
    const now = this.#now();
    const result = this.#keepingAnAdmin((tx) => {
      const user = this.#requireUser(userId, tx);
      if (confirm.trim().toLowerCase() !== user.email) throw errors.badRequest("Type the user's email to confirm");
      if (user.disabledAt) throw errors.conflict("This user is already disabled");
      tx.update(schema.users).set({ disabledAt: now, disabledBy: actor.id, updatedAt: now }).where(eq(schema.users.id, userId)).run();
      const sessions = tx.delete(schema.sessions).where(eq(schema.sessions.userId, userId)).run();
      const links = tx
        .update(schema.userLinks)
        .set({ revokedAt: now })
        .where(and(eq(schema.userLinks.userId, userId), isNull(schema.userLinks.usedAt), isNull(schema.userLinks.revokedAt)))
        .run();
      return { sessionsRevoked: sessions.changes, linksRevoked: links.changes };
    });
    this.#sockets.revalidateUser(userId);
    this.notify({ type: "security.user_disabled", userId, actorId: actor.id || null });
    return result;
  }

  /**
   * Disable several users, each as if on their own (last-admin protection,
   * sessions, notification, audit row). Never the caller's own account.
   */
  disableMany(actor: BulkActor, items: BulkItem[], bulk: string): BulkResult {
    return bulkNow(items, {
      db: this.#db,
      bulk,
      action: "users.disable",
      targetType: "user",
      envId: null,
      actor,
      now: this.#now,
      itemOf: (item) => item,
      metadata: (item) => ({ email: item.name }),
      each: ({ id, name }) => {
        if (id === actor.id) return { skip: "Your own account", metadata: {} };
        const user = this.#requireUser(id);
        if (user.disabledAt) return { skip: "Already disabled", metadata: {} };
        if (user.email !== name.trim().toLowerCase()) return { skip: `Now ${user.email}`, metadata: {} };
        return { metadata: this.disable(actor, id, user.email) };
      },
    });
  }

  enable(userId: string): void {
    const user = this.#requireUser(userId);
    if (!user.disabledAt) throw errors.conflict("This user is not disabled");
    this.#db.update(schema.users).set({ disabledAt: null, disabledBy: null, updatedAt: this.#now() }).where(eq(schema.users.id, userId)).run();
  }

  // ------------------------------------------------------------------ grants

  addGrant(actor: Actor, userId: string, input: GrantInput): Grant {
    this.#requireUser(userId);
    const [grant] = this.#validateGrants([input]);
    if (!grant) throw errors.badRequest("Invalid grant");
    const id = randomUUID();
    try {
      this.#db
        .insert(schema.userRoles)
        .values({ id, userId, roleId: grant.role, environmentId: grant.environmentId, createdAt: this.#now(), createdBy: actor.id })
        .run();
    } catch (error) {
      if (String((error as Error).message).includes("UNIQUE")) throw errors.conflict("This user already has that role there");
      throw error;
    }
    this.#sockets.revalidateUser(userId);
    if (grant.role === "admin") this.notify({ type: "security.admin_grant", userId, environmentId: grant.environmentId, actorId: actor.id || null, via: "grant" });
    return this.#grant(userId, id);
  }

  updateGrant(actor: Actor, userId: string, grantId: string, input: GrantInput): { before: GrantInput; after: Grant } {
    const [grant] = this.#validateGrants([input]);
    if (!grant) throw errors.badRequest("Invalid grant");
    const before = this.#keepingAnAdmin((tx) => {
      const row = this.#grantRow(tx, userId, grantId);
      try {
        tx.update(schema.userRoles)
          .set({ roleId: grant.role, environmentId: grant.environmentId, createdBy: actor.id })
          .where(eq(schema.userRoles.id, grantId))
          .run();
      } catch (error) {
        if (String((error as Error).message).includes("UNIQUE")) throw errors.conflict("This user already has that role there");
        throw error;
      }
      return { role: row.roleId, environmentId: row.environmentId };
    });
    this.#sockets.revalidateUser(userId);
    // Newly admin, or admin over more (an environment's admin made global).
    if (grant.role === "admin" && (before.role !== "admin" || (before.environmentId !== null && grant.environmentId === null))) {
      this.notify({ type: "security.admin_grant", userId, environmentId: grant.environmentId, actorId: actor.id || null, via: "grant" });
    }
    return { before, after: this.#grant(userId, grantId) };
  }

  removeGrant(userId: string, grantId: string): GrantInput {
    const removed = this.#keepingAnAdmin((tx) => {
      const row = this.#grantRow(tx, userId, grantId);
      tx.delete(schema.userRoles).where(eq(schema.userRoles.id, grantId)).run();
      return { role: row.roleId, environmentId: row.environmentId };
    });
    this.#sockets.revalidateUser(userId);
    return removed;
  }

  #grantRow(db: DbLike, userId: string, grantId: string) {
    const row = db
      .select()
      .from(schema.userRoles)
      .where(and(eq(schema.userRoles.id, grantId), eq(schema.userRoles.userId, userId)))
      .get();
    if (!row) throw errors.notFound("Grant not found");
    return row;
  }

  #grant(userId: string, grantId: string): Grant {
    const detail = this.get(userId).grantsDetail.find((g) => g.id === grantId);
    if (!detail) throw errors.notFound("Grant not found");
    return detail;
  }

  // --------------------------------------------------------------- sessions

  sessions(userId: string, currentSessionId: string | null): SessionView[] {
    this.#requireUser(userId);
    const now = this.#now();
    return this.#db
      .select({
        id: schema.sessions.id,
        createdAt: schema.sessions.createdAt,
        updatedAt: schema.sessions.updatedAt,
        expiresAt: schema.sessions.expiresAt,
        ipAddress: schema.sessions.ipAddress,
        userAgent: schema.sessions.userAgent,
        lastActiveAt: schema.sessionActivity.lastActiveAt,
      })
      .from(schema.sessions)
      .leftJoin(schema.sessionActivity, eq(schema.sessionActivity.sessionId, schema.sessions.id))
      .where(and(eq(schema.sessions.userId, userId), gt(schema.sessions.expiresAt, now)))
      .all()
      .map((s) => {
        const last = s.lastActiveAt && s.lastActiveAt > s.updatedAt ? s.lastActiveAt : s.updatedAt;
        return {
          id: s.id,
          createdAt: s.createdAt.toISOString(),
          lastActiveAt: last.toISOString(),
          expiresAt: s.expiresAt.toISOString(),
          ipAddress: s.ipAddress,
          userAgent: s.userAgent ? s.userAgent.slice(0, 512) : null,
          current: s.id === currentSessionId,
        };
      })
      .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
  }

  revokeSession(userId: string, sessionId: string): void {
    const res = this.#db
      .delete(schema.sessions)
      .where(and(eq(schema.sessions.id, sessionId), eq(schema.sessions.userId, userId)))
      .run();
    if (res.changes === 0) throw errors.notFound("Session not found");
    this.#sockets.revalidateUser(userId);
  }

  /** Every session of the user, except `keep` (the caller's own, for "sign out other devices"). */
  revokeSessions(userId: string, keep: string | null = null): number {
    this.#requireUser(userId);
    const res = this.#db
      .delete(schema.sessions)
      .where(and(eq(schema.sessions.userId, userId), keep ? sql`${schema.sessions.id} <> ${keep}` : undefined))
      .run();
    this.#sockets.revalidateUser(userId);
    return res.changes;
  }

  // -------------------------------------------------------------------- 2FA

  /** Remove the user's 2FA (lost device). Signs them out; a requirement restarts its grace period. */
  resetTwoFactor(userId: string, confirm: string, actor?: Actor): { sessionsRevoked: number; wasEnabled: boolean } {
    const now = this.#now();
    const result = this.#db.transaction(
      (tx) => {
        const user = this.#requireUser(userId, tx);
        if (confirm.trim().toLowerCase() !== user.email) throw errors.badRequest("Type the user's email to confirm");
        return resetTwoFactorTx(tx, userId, now);
      },
      { behavior: "immediate" },
    );
    this.#sockets.revalidateUser(userId);
    this.notify({ type: "security.2fa_reset", userId, actorId: actor?.id || null });
    return result;
  }
}

interface GrantRow {
  id: string;
  userId: string;
  role: Role;
  environmentId: string | null;
  environmentName: string | null;
  createdAt: Date;
  createdBy: string | null;
}

/** Shared by the admin route and the CLI. */
export function resetTwoFactorTx(tx: DbLike, userId: string, now: Date): { sessionsRevoked: number; wasEnabled: boolean } {
  const user = tx.select({ enabled: schema.users.twoFactorEnabled }).from(schema.users).where(eq(schema.users.id, userId)).get();
  const removed = tx.delete(schema.twoFactors).where(eq(schema.twoFactors.userId, userId)).run();
  tx.update(schema.users).set({ twoFactorEnabled: false, twoFactorGraceUntil: null, updatedAt: now }).where(eq(schema.users.id, userId)).run();
  const sessions = tx.delete(schema.sessions).where(eq(schema.sessions.userId, userId)).run();
  return { sessionsRevoked: sessions.changes, wasEnabled: Boolean(user?.enabled) || removed.changes > 0 };
}
