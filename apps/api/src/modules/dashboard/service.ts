import { and, type Db, desc, eq, gte, inArray, isNull, ne, schema } from "@rampart/db";
import { RULES_BY_ID } from "@rampart/policy";
import {
  type Actor,
  addDays,
  CHANGES_WINDOW_MS,
  can,
  type ChangedFinding,
  type ContainerChanges,
  type DeployChange,
  type EnvironmentChanges,
  type FleetRow,
  groupFindings,
  groupSubject,
  type NewCriticalCve,
  type Onboarding,
  type OnboardingStep,
  type RoleAssignment,
  scoreTrend,
  TREND_COMPARE_DAYS,
  type TwoFactorState,
  utcDay,
} from "@rampart/shared";
import type { UserNotices } from "../account/notices.ts";
import { mapLimit } from "../containers/stats.ts";
import type { EnvironmentService } from "../environments/service.ts";
import type { PostureEvaluator } from "../posture/evaluator.ts";
import type { PostureService } from "../posture/service.ts";
import type { SnapshotService } from "./snapshots.ts";

/** At most this many findings of each kind are listed (the counts are exact). */
const CHANGES_LIST_CAP = 20;
/** Finished compose jobs (their real result) and stack create/delete requests. */
const JOB_KINDS = { deploy: "deploy", redeploy: "deploy", down: "down" } as const;
const STACK_REQUESTS = { "stacks.create": "create", "stacks.delete": "delete" } as const;
/** "Invite a teammate": shown to user admins only (others can't invite). */
export const INVITE_STEP_ENABLED = true;

export interface DashboardScanner {
  criticalCves(envId: string): Promise<number>;
  newCriticalCves(envId: string, since: Date): Promise<NewCriticalCve[]>;
}

export class DashboardService {
  readonly #db: Db;
  readonly #environments: EnvironmentService;
  readonly #posture: PostureService;
  readonly #evaluator: PostureEvaluator;
  readonly #snapshots: SnapshotService;
  readonly #scanner: DashboardScanner;
  readonly #notices: UserNotices;
  readonly #now: () => Date;

  constructor(deps: {
    db: Db;
    environments: EnvironmentService;
    posture: PostureService;
    evaluator: PostureEvaluator;
    snapshots: SnapshotService;
    scanner: DashboardScanner;
    notices: UserNotices;
    now?: () => Date;
  }) {
    this.#db = deps.db;
    this.#environments = deps.environments;
    this.#posture = deps.posture;
    this.#evaluator = deps.evaluator;
    this.#snapshots = deps.snapshots;
    this.#scanner = deps.scanner;
    this.#notices = deps.notices;
    this.#now = deps.now ?? (() => new Date());
  }

  requireEnvironment(envId: string): void {
    this.#environments.require(envId);
  }

  #readable(roles: RoleAssignment[]) {
    return this.#environments.list().filter((e) => can(roles, "environments:read", e.id));
  }

  // ---------------------------------------------------------------- fleet

  /** One row per environment the user can read; each column only with its permission there. */
  async fleet(roles: RoleAssignment[]): Promise<FleetRow[]> {
    const today = utcDay(this.#now());
    const settled = await mapLimit(this.#readable(roles), 4, async (env): Promise<FleetRow> => {
      const canPosture = can(roles, "posture:read", env.id);
      const canScans = can(roles, "scans:read", env.id);
      const state = this.#evaluator.state(env.id);
      const live = env.status === "online" && Boolean(state?.evaluatedAt) && Boolean(state?.containers);
      const snapshots = this.#snapshots.since(env.id, addDays(today, -(TREND_COMPARE_DAYS + 1)));
      const last = live ? null : this.#snapshots.latest(env.id);
      const row: FleetRow = {
        id: env.id,
        name: env.name,
        type: env.type,
        status: env.status,
        lastSeenAt: env.lastSeenAt?.toISOString() ?? null,
        score: null,
        grade: null,
        trend: null,
        criticalCves: null,
        openFindings: null,
        scoreCounts: null,
        containers: null,
        asOf: last?.day ?? null,
      };
      if (live) {
        row.containers = state?.containers ?? null;
        if (canPosture) {
          const summary = this.#posture.summary(env.id);
          row.score = summary.score;
          row.grade = summary.grade;
          row.openFindings = summary.counts;
          row.scoreCounts = summary.scoreCounts;
        }
        if (canScans) row.criticalCves = await this.#scanner.criticalCves(env.id).catch(() => snapshots.at(-1)?.criticalCves ?? null);
      } else if (last) {
        row.containers = last.containers;
        if (canPosture) {
          row.score = last.score;
          row.grade = last.grade;
          row.openFindings = last.findings;
          row.scoreCounts = last.findings;
        }
        if (canScans) row.criticalCves = last.criticalCves;
      }
      if (row.score !== null) row.trend = scoreTrend(snapshots, today, row.score);
      return row;
    });
    // An environment deleted mid-request drops out.
    return settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  }

  // ---------------------------------------------------------------- what changed

  #actors(ids: (string | null)[]): Map<string, Actor> {
    const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
    if (!wanted.length) return new Map();
    return new Map(
      this.#db
        .select({ id: schema.users.id, name: schema.users.name })
        .from(schema.users)
        .where(inArray(schema.users.id, wanted))
        .all()
        .map((u) => [u.id, u]),
    );
  }

  /** The last 24 hours, from finding history, scans and the audit log: nothing new is tracked. */
  async changes(envId: string, roles: RoleAssignment[]): Promise<EnvironmentChanges> {
    this.#environments.require(envId);
    const until = this.#now();
    const since = new Date(until.getTime() - CHANGES_WINDOW_MS);
    const showActors = can(roles, "audit:read", envId);
    const state = this.#evaluator.state(envId);

    let findings: EnvironmentChanges["findings"] = null;
    if (can(roles, "posture:read", envId)) {
      const events = this.#db
        .select({ e: schema.findingEvents, f: schema.findings })
        .from(schema.findingEvents)
        .innerJoin(schema.findings, eq(schema.findings.id, schema.findingEvents.findingId))
        .where(and(eq(schema.findings.environmentId, envId), gte(schema.findingEvents.at, since)))
        .orderBy(desc(schema.findingEvents.at))
        .all();
      // A finding opened and fixed within the window shows once in each list; the latest event wins within a
      // list. A problem in an image shows once, however many services use it.
      const changed = (rows: typeof events, status: "open" | "fixed"): ChangedFinding[] => {
        const latest = new Map<string, (typeof events)[number]>();
        for (const r of rows) if (!latest.has(r.f.id)) latest.set(r.f.id, r);
        const groups = groupFindings([...latest.values()].map(({ e, f }) => ({ ...f, status, subject: f.targetRef, at: e.at })));
        return groups.map(({ members }) => ({
          id: members[0].id,
          ruleId: members[0].ruleId,
          title: RULES_BY_ID.get(members[0].ruleId)?.title ?? members[0].ruleId,
          severity: members[0].severity,
          subject: groupSubject(members),
          at: members[0].at.toISOString(),
        }));
      };
      const opened = changed(events.filter((r) => r.e.fromStatus === null), "open");
      const fixed = changed(events.filter((r) => r.e.toStatus === "fixed"), "fixed");
      const rank = { critical: 0, high: 1, medium: 2, low: 3 } as const;
      const sort = (a: ChangedFinding, b: ChangedFinding) => rank[a.severity] - rank[b.severity] || b.at.localeCompare(a.at);
      findings = {
        opened: [...opened].sort(sort).slice(0, CHANGES_LIST_CAP),
        fixed: [...fixed].sort(sort).slice(0, CHANGES_LIST_CAP),
        openedCount: opened.length,
        fixedCount: fixed.length,
      };
    }

    let cves: EnvironmentChanges["cves"] = null;
    if (can(roles, "scans:read", envId)) {
      try {
        cves = { items: await this.#scanner.newCriticalCves(envId, since), available: true };
      } catch {
        cves = { items: [], available: false };
      }
    }

    const audit = (actions: string[]) =>
      this.#db
        .select()
        .from(schema.auditLog)
        .where(and(eq(schema.auditLog.envId, envId), inArray(schema.auditLog.action, actions), gte(schema.auditLog.createdAt, since)))
        .orderBy(desc(schema.auditLog.createdAt))
        .all()
        .filter((r) => r.outcome !== "denied");

    let deploys: DeployChange[] | null = null;
    if (can(roles, "stacks:read", envId)) {
      const rows = audit(["stacks.job_finished", ...Object.keys(STACK_REQUESTS)]).flatMap((r): { r: typeof r; action: DeployChange["action"] }[] => {
        if (r.action === "stacks.job_finished") {
          const kind = JOB_KINDS[r.metadata.kind as keyof typeof JOB_KINDS];
          return kind ? [{ r, action: kind }] : [];
        }
        // A refused or failed create/delete changed nothing.
        return r.outcome === "success" ? [{ r, action: STACK_REQUESTS[r.action as keyof typeof STACK_REQUESTS] }] : [];
      });
      const actors = showActors ? this.#actors(rows.map(({ r }) => r.userId)) : new Map<string, Actor>();
      deploys = rows.map(({ r, action }) => ({
        at: r.createdAt.toISOString(),
        action,
        stack: typeof r.metadata.name === "string" ? r.metadata.name : (r.targetRef ?? "unknown"),
        outcome: r.outcome === "success" ? "success" : "failure",
        actor: showActors && r.userId ? (actors.get(r.userId) ?? { id: r.userId, name: "Deleted user" }) : null,
      }));
    }

    let containers: ContainerChanges | null = null;
    if (can(roles, "containers:read", envId)) {
      const removedRows = audit(["containers.remove"]).filter((r) => r.outcome === "success");
      const actors = showActors ? this.#actors(removedRows.map((r) => r.userId)) : new Map<string, Actor>();
      // Subjects whose first finding ever is in the window: new services/containers (findings are the only history we keep).
      const firstSeen = this.#db
        .select({ ref: schema.findings.targetRef, at: schema.findings.firstSeenAt })
        .from(schema.findings)
        .where(eq(schema.findings.environmentId, envId))
        .all();
      const earliest = new Map<string, number>();
      for (const r of firstSeen) earliest.set(r.ref, Math.min(earliest.get(r.ref) ?? Number.POSITIVE_INFINITY, r.at.getTime()));
      const appeared = [...earliest.entries()].filter(([, at]) => at >= since.getTime()).map(([ref]) => ref);
      // Subjects whose findings were closed as "removed" (no container left) in the window, and still gone.
      const gone = this.#db
        .selectDistinct({ ref: schema.findings.targetRef })
        .from(schema.findingEvents)
        .innerJoin(schema.findings, eq(schema.findings.id, schema.findingEvents.findingId))
        .where(and(eq(schema.findings.environmentId, envId), eq(schema.findingEvents.toStatus, "removed"), gte(schema.findingEvents.at, since)))
        .all()
        .map((r) => r.ref)
        .filter((ref) => !state?.subjects.has(ref));
      const beforeDay = addDays(utcDay(until), -1);
      const before = this.#snapshots.on(envId, beforeDay);
      containers = {
        removed: removedRows.map((r) => ({
          at: r.createdAt.toISOString(),
          name: typeof r.metadata.name === "string" ? r.metadata.name : (r.targetRef ?? "unknown").slice(0, 12),
          actor: showActors && r.userId ? (actors.get(r.userId) ?? { id: r.userId, name: "Deleted user" }) : null,
        })),
        appeared: appeared.sort(),
        disappeared: gone.sort(),
        counts: { before: before?.containers ?? null, beforeDay: before ? beforeDay : null, now: state?.containers ?? null },
      };
    }

    return { since: since.toISOString(), until: until.toISOString(), findings, cves, deploys, containers };
  }

  // ---------------------------------------------------------------- first-run checklist

  onboarding(userId: string, roles: RoleAssignment[], twoFactor: TwoFactorState): Onboarding {
    const envs = this.#readable(roles);
    const ids = envs.map((e) => e.id);
    const first = envs[0]?.id ?? null;
    const firstWith = (permission: Parameters<typeof can>[1]) => envs.find((e) => can(roles, permission, e.id))?.id ?? null;
    const state = this.#db.select().from(schema.userOnboarding).where(eq(schema.userOnboarding.userId, userId)).get();

    const connected = envs.some((e) => e.lastSeenAt !== null);
    const scanned =
      ids.length > 0 &&
      Boolean(
        this.#db
          .select({ id: schema.scans.id })
          .from(schema.scans)
          .where(and(inArray(schema.scans.environmentId, ids), eq(schema.scans.status, "done")))
          .limit(1)
          .get(),
      );
    const riskHandled =
      ids.length > 0 &&
      (Boolean(
        this.#db
          .select({ id: schema.findingEvents.id })
          .from(schema.findingEvents)
          .innerJoin(schema.findings, eq(schema.findings.id, schema.findingEvents.findingId))
          .where(and(inArray(schema.findings.environmentId, ids), inArray(schema.findingEvents.toStatus, ["accepted", "fixed"])))
          .limit(1)
          .get(),
      ) ||
        Boolean(
          this.#db
            .select({ id: schema.cveAcceptances.id })
            .from(schema.cveAcceptances)
            .where(inArray(schema.cveAcceptances.environmentId, ids))
            .limit(1)
            .get(),
        ));

    const scanEnv = firstWith("scans:read");
    const postureEnv = firstWith("posture:read");
    const steps: OnboardingStep[] = [
      { id: "environment", done: connected, href: can(roles, "environments:manage") ? "/settings/environments" : first ? `/env/${first}` : null },
      { id: "scan", done: scanned, href: scanEnv ? `/env/${scanEnv}/vulnerabilities` : null },
      { id: "posture", done: Boolean(state?.postureViewedAt), href: postureEnv ? `/env/${postureEnv}/posture` : null },
    ];
    // Accepting a risk is the admin's, and so is editing the stack that fixes one: nobody else can finish this step.
    const riskEnv = firstWith("posture:accept");
    if (riskEnv) steps.push({ id: "risk", done: riskHandled, href: `/env/${riskEnv}/posture` });
    if (INVITE_STEP_ENABLED && can(roles, "users:manage")) {
      // Done once anyone else has an account (invited or active).
      const others = this.#db.select({ id: schema.users.id }).from(schema.users).where(ne(schema.users.id, userId)).limit(1).get();
      steps.push({ id: "invite", done: Boolean(others), href: "/settings/users?invite=1" });
    }
    // A recommendation the user can dismiss alone, unless 2FA is required of
    // them. Once dismissed it never comes back (nor a finished checklist with
    // it): if 2FA is required later, the banner says so.
    if (twoFactor.enabled || !this.#notices.dismissed(userId, "2fa_step")) {
      steps.push({
        id: "two_factor",
        done: twoFactor.enabled,
        href: "/settings/account?enrol=1",
        ...(twoFactor.enabled || twoFactor.required ? {} : { notice: "2fa_step" }),
      });
    }
    const complete = steps.every((s) => s.done);
    const dismissed = Boolean(state?.dismissedAt);
    return { visible: !dismissed && !complete, dismissed, complete, steps };
  }

  /** Idempotent: the first visit is kept. Returns whether anything changed. */
  markPostureViewed(userId: string): boolean {
    return this.#set(userId, "postureViewedAt");
  }

  dismiss(userId: string): boolean {
    return this.#set(userId, "dismissedAt");
  }

  #set(userId: string, column: "postureViewedAt" | "dismissedAt"): boolean {
    const now = this.#now();
    this.#db.insert(schema.userOnboarding).values({ userId }).onConflictDoNothing().run();
    return (
      this.#db
        .update(schema.userOnboarding)
        .set({ [column]: now })
        .where(and(eq(schema.userOnboarding.userId, userId), isNull(schema.userOnboarding[column])))
        .run().changes > 0
    );
  }
}
