import { and, type Db, desc, eq, gte, isNull, lt, lte, or, type SQL, schema, sql, verifyAuditChain } from "@bulkhead/db";
import type { AuditActor, AuditActorOption, AuditEntryView, AuditFilters, AuditOutcome } from "@bulkhead/shared";

const { auditLog, users, environments } = schema;

const metaActor = sql`json_extract(${auditLog.metadata}, '$.actor')`;

/** SQL conditions for the shared filters (list + export). */
export function auditWhere(f: AuditFilters): SQL[] {
  const where: SQL[] = [];
  if (f.actor === "cli") where.push(sql`${metaActor} = 'cli'`);
  else if (f.actor === "system") where.push(and(isNull(auditLog.userId), sql`${metaActor} = 'system'`) as SQL);
  else if (f.actor === "anonymous") where.push(and(isNull(auditLog.userId), sql`coalesce(${metaActor}, '') not in ('cli', 'system')`) as SQL);
  else if (f.actor) where.push(eq(auditLog.userId, f.actor));

  // Case-sensitive prefix match ("containers." matches "containers.stop").
  if (f.action) where.push(sql`substr(${auditLog.action}, 1, ${f.action.length}) = ${f.action}`);

  // A container's history survives compose recreates: match its id OR its name.
  const byName = f.targetName
    ? (and(eq(auditLog.targetType, "container"), sql`json_extract(${auditLog.metadata}, '$.name') = ${f.targetName}`) as SQL)
    : undefined;
  const byRef = f.target ? eq(auditLog.targetRef, f.target) : undefined;
  if (byRef && byName) where.push(or(byRef, byName) as SQL);
  else if (byRef) where.push(byRef);
  else if (byName) where.push(byName);

  if (f.targetType) where.push(eq(auditLog.targetType, f.targetType));
  if (f.env) where.push(eq(auditLog.envId, f.env));
  if (f.outcome) where.push(eq(auditLog.outcome, f.outcome));
  if (f.from) where.push(gte(auditLog.createdAt, new Date(f.from)));
  if (f.to) where.push(lte(auditLog.createdAt, new Date(f.to)));
  return where;
}

const str = (v: unknown) => (typeof v === "string" ? v : null);

type Joined = {
  row: typeof auditLog.$inferSelect;
  userName: string | null;
  userEmail: string | null;
  envName: string | null;
};

function toView({ row, userName, userEmail, envName }: Joined): AuditEntryView {
  const meta = row.metadata ?? {};
  let actor: AuditActor;
  if (row.userId) actor = { kind: "user", id: row.userId, name: userName, email: userEmail };
  else if (meta.actor === "cli") actor = { kind: "cli", osUser: str(meta.osUser) };
  else if (meta.actor === "system") actor = { kind: "system" };
  else actor = { kind: "anonymous" };
  const dropped = meta.suppressedSinceLastRow;
  return {
    id: row.id,
    seq: row.seq,
    createdAt: row.createdAt.toISOString(),
    actor,
    action: row.action,
    targetType: row.targetType,
    targetRef: row.targetRef,
    envId: row.envId,
    envName,
    outcome: (row.outcome ?? "error") as AuditOutcome,
    ip: row.ip,
    dropped: typeof dropped === "number" ? dropped : 0,
    metadata: meta,
    hash: row.hash,
    prevHash: row.prevHash,
  };
}

/** Read side of the audit log. There is deliberately no update or delete here. */
export class AuditService {
  readonly #db: Db;
  readonly exportCap: number;

  constructor(deps: { db: Db; exportCap?: number }) {
    this.#db = deps.db;
    this.exportCap = deps.exportCap ?? 50_000;
  }

  #select() {
    return this.#db
      .select({ row: auditLog, userName: users.name, userEmail: users.email, envName: environments.name })
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.userId))
      .leftJoin(environments, eq(environments.id, auditLog.envId));
  }

  /** Newest first; `cursor` = the last seq of the previous page. */
  list(filters: AuditFilters, page: { cursor?: number | undefined; limit: number }) {
    const where = auditWhere(filters);
    if (page.cursor) where.push(lt(auditLog.seq, page.cursor));
    const rows = this.#select()
      .where(and(...where))
      .orderBy(desc(auditLog.seq))
      .limit(page.limit + 1)
      .all();
    const entries = rows.slice(0, page.limit).map(toView);
    const last = entries.at(-1);
    return { entries, nextCursor: rows.length > page.limit && last?.seq ? last.seq : null };
  }

  get(id: string): AuditEntryView | undefined {
    const row = this.#select().where(eq(auditLog.id, id)).get();
    return row ? toView(row) : undefined;
  }

  count(filters: AuditFilters): number {
    const row = this.#db
      .select({ n: sql<number>`count(*)` })
      .from(auditLog)
      .where(and(...auditWhere(filters)))
      .get();
    return row?.n ?? 0;
  }

  /** Matching rows newest first, in chunks, at most `cap` rows. */
  *iterate(filters: AuditFilters, cap = this.exportCap, chunk = 500): Generator<AuditEntryView[]> {
    let cursor: number | undefined;
    let sent = 0;
    while (sent < cap) {
      const { entries, nextCursor } = this.list(filters, { cursor, limit: Math.min(chunk, cap - sent) });
      if (entries.length === 0) return;
      sent += entries.length;
      yield entries;
      if (!nextCursor) return;
      cursor = nextCursor;
    }
  }

  /** Everyone who appears in the log, for the actor filter. */
  actors(): AuditActorOption[] {
    const kind = sql<string>`case when ${auditLog.userId} is not null then 'user' when ${metaActor} = 'cli' then 'cli' when ${metaActor} = 'system' then 'system' else 'anonymous' end`;
    const rows = this.#db
      .select({
        kind,
        userId: auditLog.userId,
        name: users.name,
        email: users.email,
        rows: sql<number>`count(*)`,
      })
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.userId))
      .groupBy(kind, auditLog.userId)
      .all();
    return rows
      .map((r): AuditActorOption => {
        if (r.kind === "user" && r.userId) {
          return { actor: { kind: "user", id: r.userId, name: r.name, email: r.email }, rows: r.rows };
        }
        const actor: AuditActor = r.kind === "cli" ? { kind: "cli", osUser: null } : r.kind === "system" ? { kind: "system" } : { kind: "anonymous" };
        return { actor, rows: r.rows };
      })
      .sort((a, b) => b.rows - a.rows);
  }

  verify() {
    return verifyAuditChain(this.#db);
  }
}
