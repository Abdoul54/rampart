import { randomUUID } from "node:crypto";
import { and, type Db, eq, type FindingRow, schema } from "@rampart/db";
import {
  acceptanceCovers,
  type ContainerInspect,
  type ContainerRuntime,
  evaluateCompose,
  evaluateContainer,
  evaluateImage,
  type ImageScanFacts,
  normalizeCompose,
  RULES_BY_ID,
  type SelfComponent,
  SELF_LABEL,
  type SecretRef,
  secretRefs,
  SEVERITIES,
  type Severity,
  type Subject,
  subjectOf,
  uncoveredSecrets,
} from "@rampart/policy";
import { type FindingStatus, imageRepositories } from "@rampart/shared";
import { parse } from "yaml";
import { writeAuditInTransaction } from "../audit/service.ts";
import type { DockerClient, DockerClients } from "../environments/docker.ts";
import { withTimeout } from "../environments/docker.ts";
import type { EnvironmentService } from "../environments/service.ts";
import { envFileEntries } from "../stacks/env-scrub.ts";
import { Debouncer, EventWatcher, isPostureEvent, STATE_EVENTS, WATCHED_EVENTS } from "./events.ts";

import { MainProcessUsers, type RuntimeInspect } from "./runtime-user.ts";
import { AGENT_PACE, type PacerOptions, pacedClient, RequestPacer } from "../../lib/pacer.ts";
import { type NetworkedInspect, verifiedAgents, verifiedSocketProxies } from "./self-proxy.ts";

/**
 * Evaluates every container of an environment against the policy and turns
 * the result into finding transitions. Which containers are affected lives
 * in memory only (CLAUDE.md rule 2); the findings and their history are in
 * the database.
 */

export const EVALUATE_INTERVAL_MS = 5 * 60_000;
export const WATCH_SYNC_MS = 30_000;
/** Container changes reach open pages after this much quiet (a compose up starts several at once). */
const CHANGED_DEBOUNCE = { quietMs: 250, maxWaitMs: 1_000 };
const INSPECT_CONCURRENCY = 8;
/** At most this many transitions are listed in one audit row (the count is always exact). */
export const AUDIT_TRANSITIONS_CAP = 200;

export interface LiveContainer {
  id: string;
  name: string;
  state: string;
  /** Labelled as Rampart's (rampart.self), or this very process. Display only: labels can be set by anyone. */
  isSelf: boolean;
  /** Which part of Rampart it is, *verified*: this process ("app"), or a socket proxy verifySocketProxy accepts. */
  component: SelfComponent | null;
}

export interface LiveViolation {
  severity: Severity;
  detail: string;
  containers: LiveContainer[];
  /** Image rules: the image it's about (of its first container, when a service runs two during an update). */
  image: ImageOf | null;
  /** RP-I004: the secrets found, in every image the subject runs. */
  secrets: SecretRef[] | null;
}

export interface ImageOf {
  id: string;
  /** What the container calls it. */
  ref: string;
}

export interface SubjectState {
  subject: Subject;
  containers: LiveContainer[];
  /** Labels of the first container (exceptions are matched on them). */
  isSelf: boolean;
  /** Which part of Rampart, verified (from its first verified container). Documented exceptions need it. */
  component: SelfComponent | null;
  violations: Map<string, LiveViolation>;
  /**
   * A container of this subject runs an image with no finished scan yet: its
   * image rules (RP-I…) can't be judged, so their findings keep their status.
   */
  awaitingScan: boolean;
}

export interface EnvironmentState {
  evaluatedAt: Date | null;
  error: string | null;
  subjects: Map<string, SubjectState>;
  /** All containers at the last evaluation (Rampart's own included). */
  containers: { running: number; total: number } | null;
}

export interface Transition {
  findingId: string;
  ruleId: string;
  subject: string;
  from: FindingStatus | null;
  to: FindingStatus;
  /** The finding's severity now. */
  severity?: Severity;
  targetType?: "service" | "container";
  image?: ImageOf | null;
  /** An accepted finding opened again for a secret its acceptance wasn't given for: news, unlike one that expired. */
  newSecret?: boolean;
}

const rank = (s: Severity) => SEVERITIES.indexOf(s);

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  });
  await Promise.all(workers);
  return out;
}

type Summary = { Id: string; Names?: string[]; State?: string; Labels?: Record<string, string> | null };

export class PostureEvaluator {
  readonly #db: Db;
  readonly #environments: EnvironmentService;
  readonly #clients: DockerClients;
  readonly #selfContainerId: string | null;
  readonly #now: () => Date;
  readonly #log: (message: string) => void;
  readonly #intervalMs: number;
  readonly #debounce: { quietMs: number; maxWaitMs: number };
  readonly #states = new Map<string, EnvironmentState>();
  readonly #running = new Map<string, Promise<void>>();
  readonly #rerun = new Set<string>();
  readonly #watchers = new Map<string, { endpoint: string; watcher: EventWatcher; debouncer: Debouncer; changed: Debouncer }>();
  readonly #runtimeUsers: MainProcessUsers;
  /** Agent environments: one pacer each, so an evaluation stays under the tunnel's rate. */
  readonly #pacers = new Map<string, RequestPacer>();
  readonly #agentPace: PacerOptions;
  /** Containers already logged as an unverified socket-proxy claim. */
  readonly #unverifiedLogged = new Set<string>();
  #timers: NodeJS.Timeout[] = [];
  #stopped = false;
  /**
   * Scan results for the image rules (RP-I…), set by the scanner. Images
   * without a finished scan get no facts, so no image findings.
   */
  /** A container in this environment was created, started, stopped… (debounced). Set at wiring time: tells open pages. */
  onContainersChanged: (envId: string) => void = () => {};
  imageFacts: ((envId: string, images: { imageId: string; repositories: string[] }[]) => Map<string, ImageScanFacts>) | null = null;
  /** The container the environment's connected agent runs in (agent environments), for its verified exception. */
  connectedAgent: (envId: string) => string | null = () => null;
  /** After every successful evaluation (the daily posture snapshot). Errors are logged, never thrown. */
  onEvaluated: (envId: string) => void | Promise<void> = () => {};
  /** Finding changes of one evaluation, after they're committed (notifications). */
  onTransitions: (envId: string, transitions: Transition[]) => void = () => {};

  constructor(deps: {
    db: Db;
    environments: EnvironmentService;
    clients: DockerClients;
    selfContainerId: string | null;
    now?: () => Date;
    log?: (message: string) => void;
    intervalMs?: number;
    debounce?: { quietMs: number; maxWaitMs: number };
    /** How an evaluation paces its requests on an agent environment. */
    agentPace?: PacerOptions;
  }) {
    this.#db = deps.db;
    this.#environments = deps.environments;
    this.#clients = deps.clients;
    this.#selfContainerId = deps.selfContainerId;
    this.#now = deps.now ?? (() => new Date());
    this.#log = deps.log ?? ((m) => console.log(m));
    this.#intervalMs = deps.intervalMs ?? EVALUATE_INTERVAL_MS;
    this.#debounce = deps.debounce ?? { quietMs: 2_000, maxWaitMs: 10_000 };
    this.#runtimeUsers = new MainProcessUsers({ now: () => this.#now().getTime() });
    this.#agentPace = deps.agentPace ?? AGENT_PACE;
  }

  state(envId: string): EnvironmentState | undefined {
    return this.#states.get(envId);
  }

  isEvaluating(envId: string): boolean {
    return this.#running.has(envId);
  }

  /**
   * Evaluate now. Calls during a run are merged into one more run after it,
   * so the result always reflects a start after the call.
   */
  evaluate(envId: string): Promise<void> {
    const running = this.#running.get(envId);
    if (running) {
      // The running task loops once more before it settles.
      this.#rerun.add(envId);
      return running;
    }
    const task = (async () => {
      do {
        this.#rerun.delete(envId);
        await this.#evaluateOnce(envId);
      } while (this.#rerun.has(envId) && !this.#stopped);
    })().finally(() => this.#running.delete(envId));
    this.#running.set(envId, task);
    return task;
  }

  async #evaluateOnce(envId: string): Promise<void> {
    const env = this.#environments.get(envId);
    if (!env) return;
    const state = this.#states.get(envId) ?? { evaluatedAt: null, error: null, subjects: new Map(), containers: null };
    this.#states.set(envId, state);
    let live: { subjects: Map<string, SubjectState>; incomplete: Set<string>; containers: { running: number; total: number } };
    try {
      live = await this.#collect(env);
    } catch (error) {
      state.error = (error as Error).message.slice(0, 300);
      return;
    }
    // The environment may have been deleted while Docker answered.
    if (!this.#environments.get(envId)) return;
    const transitions = this.#apply(envId, live.subjects, live.incomplete);
    state.subjects = live.subjects;
    state.containers = live.containers;
    state.evaluatedAt = this.#now();
    state.error = null;
    if (transitions.length) this.#log(`[posture] ${env.name}: ${transitions.length} finding change(s)`);
    if (transitions.length) {
      try {
        this.onTransitions(envId, transitions);
      } catch (error) {
        this.#log(`[posture] ${env.name}: notifying failed: ${(error as Error).message}`);
      }
    }
    try {
      await this.onEvaluated(envId);
    } catch (error) {
      this.#log(`[posture] ${env.name}: snapshot failed: ${(error as Error).message}`);
    }
  }

  /** The environment's client; an agent's is paced (its tunnel refuses requests past its rate). */
  #client(env: { id: string; endpoint: string; type: string }): DockerClient {
    const client = this.#clients.get(env);
    if (env.type !== "agent") return client;
    let pacer = this.#pacers.get(env.id);
    if (!pacer) {
      pacer = new RequestPacer(this.#agentPace);
      this.#pacers.set(env.id, pacer);
    }
    return pacedClient(client, pacer);
  }

  async #collect(env: { id: string; endpoint: string; type: string }) {
    const client = this.#client(env);
    const list = (await withTimeout(client.listContainers({ all: true }))) as unknown as Summary[];
    const results = await mapLimit(list, INSPECT_CONCURRENCY, async (summary) => {
      try {
        const inspect = (await withTimeout(client.getContainer(summary.Id).inspect())) as unknown as ContainerInspect;
        // RP-C008 judges the user PID 1 runs as, when it can be observed (never throws).
        const runtime: ContainerRuntime = await this.#runtimeUsers.observe(env.id, client, inspect as unknown as RuntimeInspect);
        return { summary, inspect, runtime };
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        return { summary, inspect: null, gone: status === 404 };
      }
    });

    // Rampart's socket proxy, verified (labels only nominate candidates): see self-proxy.ts.
    const inspected = results.flatMap((r) => (r.inspect ? [r.inspect as unknown as NetworkedInspect] : []));
    const self = this.#selfContainerId ? (inspected.find((i) => i.Id.startsWith(this.#selfContainerId as string)) ?? null) : null;
    const proxies = await verifiedSocketProxies({ client, endpoint: env.endpoint, self, containers: inspected });
    const agents = await verifiedAgents({ client, connectedAgent: this.connectedAgent(env.id), containers: inspected });
    for (const [what, rejected] of [["socket proxy", proxies.rejected], ["agent", agents.rejected]] as const) {
      for (const [id, missing] of rejected) {
        if (this.#unverifiedLogged.has(id)) continue;
        this.#unverifiedLogged.add(id);
        const name = inspected.find((i) => i.Id === id)?.Name.replace(/^\//, "") ?? id.slice(0, 12);
        this.#log(`[posture] ${name} is labelled as Rampart's ${what} but isn't verified (missing: ${missing.join("; ")}): its findings get no exception`);
      }
    }

    const subjects = new Map<string, SubjectState>();
    const incomplete = new Set<string>();
    const byImage: { imageId: string; ref: string; repositories: string[]; entry: SubjectState; container: LiveContainer }[] = [];
    for (const r of results) {
      if (!r.inspect) {
        // Removed between list and inspect: ignore. Otherwise we can't judge this subject now.
        if (!("gone" in r && r.gone)) {
          incomplete.add(subjectOf({ Id: r.summary.Id, Name: r.summary.Names?.[0] ?? r.summary.Id, Config: { Labels: r.summary.Labels ?? {} }, HostConfig: {} }).ref);
        }
        continue;
      }
      const inspect = r.inspect;
      const subject = subjectOf(inspect);
      // This very process: the app, whatever its labels say.
      const isThisProcess = this.#selfContainerId !== null && inspect.Id.startsWith(this.#selfContainerId);
      const component = isThisProcess ? "app" : proxies.verified.has(inspect.Id) ? "socket-proxy" : agents.verified.has(inspect.Id) ? "agent" : null;
      const container: LiveContainer = {
        id: inspect.Id,
        name: inspect.Name.replace(/^\//, ""),
        state: r.summary.State ?? "unknown",
        isSelf: inspect.Config.Labels?.[SELF_LABEL] === "true" || isThisProcess,
        component,
      };
      let entry = subjects.get(subject.ref);
      if (!entry) {
        entry = { subject, containers: [], isSelf: false, component: null, violations: new Map(), awaitingScan: false };
        subjects.set(subject.ref, entry);
      }
      entry.containers.push(container);
      entry.isSelf ||= container.isSelf;
      entry.component ??= component;
      for (const result of evaluateContainer(inspect, undefined, "runtime" in r ? r.runtime : {})) addViolation(entry, result.ruleId, result.severity, result.detail, [container]);
      if (inspect.Image) byImage.push({ imageId: inspect.Image, ref: inspect.Config.Image || inspect.Image, repositories: imageRepositories(inspect.Config.Image ? [inspect.Config.Image] : []), entry, container });
    }

    // Image rules (RP-I…): the image's latest scan counts for every container running it.
    if (this.imageFacts && byImage.length) {
      const facts = this.imageFacts(env.id, byImage);
      for (const b of byImage) {
        const f = facts.get(b.imageId);
        if (!f) {
          b.entry.awaitingScan = true;
          continue;
        }
        for (const result of evaluateImage(f)) {
          addViolation(b.entry, result.ruleId, result.severity, result.detail, [b.container], { image: { id: b.imageId, ref: b.ref }, secrets: result.secrets ?? null });
        }
      }
    }

    // Rules that judge deployed Rampart stacks from their stored compose file (RP-C014).
    const stacks = this.#db.select().from(schema.stacks).where(eq(schema.stacks.environmentId, env.id)).all();
    for (const stack of stacks) {
      if (![...subjects.values()].some((s) => s.subject.project === stack.name)) continue;
      let raw: unknown;
      try {
        raw = parse(stack.composeYaml, { merge: true });
      } catch {
        continue;
      }
      const entries = envFileEntries(stack.envFile ?? "");
      const project = normalizeCompose(raw, {
        project: stack.name,
        env: Object.fromEntries(entries.map((e) => [e.name, e.value])),
        envFiles: { ".env": entries.map((e) => e.name) },
      });
      for (const svc of evaluateCompose(project, {}, { runtimeOnly: true })) {
        const entry = subjects.get(svc.subject.ref);
        if (!entry) continue;
        for (const result of svc.results) addViolation(entry, result.ruleId, result.severity, result.detail, entry.containers);
      }
    }
    for (const ref of incomplete) subjects.delete(ref);
    const containers = { running: list.filter((c) => c.State === "running").length, total: list.length };
    return { subjects, incomplete, containers };
  }

  /** Turn one evaluation into finding transitions, in one transaction with its audit row. */
  #apply(envId: string, subjects: Map<string, SubjectState>, incomplete: Set<string>): Transition[] {
    const now = this.#now();
    const transitions: Transition[] = [];
    this.#db.transaction(
      (tx) => {
        const rows = tx.select().from(schema.findings).where(eq(schema.findings.environmentId, envId)).all();
        const byKey = new Map(rows.map((r) => [`${r.ruleId}\n${r.targetRef}`, r]));
        const event = (findingId: string, from: FindingStatus | null, to: FindingStatus, reason: string) =>
          tx.insert(schema.findingEvents).values({ id: randomUUID(), findingId, at: now, fromStatus: from, toStatus: to, actorId: null, reason, acceptedUntil: null }).run();
        const move = (row: FindingRow, to: FindingStatus, reason: string, extra: Partial<FindingRow> = {}, news: Pick<Transition, "newSecret"> = {}) => {
          tx.update(schema.findings)
            .set({ status: to, statusChangedAt: now, acceptedBy: null, reason: null, acceptedUntil: null, acceptedSecrets: null, ...extra })
            .where(eq(schema.findings.id, row.id))
            .run();
          event(row.id, row.status, to, reason);
          transitions.push({
            findingId: row.id,
            ruleId: row.ruleId,
            subject: row.targetRef,
            from: row.status,
            to,
            severity: (extra.severity as Severity | undefined) ?? (row.severity as Severity),
            targetType: row.targetType,
            image: extra.imageId ? { id: extra.imageId, ref: extra.imageRef ?? extra.imageId } : null,
            ...news,
          });
        };

        for (const entry of subjects.values()) {
          for (const [ruleId, v] of entry.violations) {
            const row = byKey.get(`${ruleId}\n${entry.subject.ref}`);
            const seen = {
              lastSeenAt: now,
              severity: v.severity,
              detail: v.detail,
              project: entry.subject.project,
              imageId: v.image?.id ?? null,
              imageRef: v.image?.ref ?? null,
              secrets: v.secrets,
            };
            if (!row) {
              const id = randomUUID();
              tx.insert(schema.findings)
                .values({
                  id,
                  environmentId: envId,
                  ruleId,
                  targetType: entry.subject.type,
                  targetRef: entry.subject.ref,
                  status: "open",
                  firstSeenAt: now,
                  statusChangedAt: now,
                  ...seen,
                })
                .run();
              event(id, null, "open", "Detected");
              transitions.push({ findingId: id, ruleId, subject: entry.subject.ref, from: null, to: "open", severity: v.severity, targetType: entry.subject.type, image: v.image });
            } else if (row.status === "open") {
              tx.update(schema.findings).set(seen).where(eq(schema.findings.id, row.id)).run();
            } else if (row.status === "accepted" && row.acceptedUntil && row.acceptedUntil > now) {
              if (acceptanceCovers(row, v)) {
                // An acceptance from before 0.8.1 learns which secrets it was given for.
                tx.update(schema.findings)
                  .set({ ...seen, acceptedSecrets: v.secrets ? (row.acceptedSecrets ?? v.secrets) : null })
                  .where(eq(schema.findings.id, row.id))
                  .run();
              } else {
                // Only a secret this subject wasn't known to have is news (a planned deploy's acceptance doesn't cover what still runs).
                const uncovered = row.acceptedSecrets && uncoveredSecrets(v.secrets ?? [], row.acceptedSecrets);
                move(row, "open", newSecretReason(uncovered), seen, { newSecret: uncovered !== null && uncoveredSecrets(uncovered, row.secrets ?? []).length > 0 });
              }
            } else {
              const reason = row.status === "accepted" ? "Acceptance expired" : "Violated again";
              move(row, "open", reason, seen);
            }
          }
        }

        for (const row of rows) {
          if (!RULES_BY_ID.has(row.ruleId) || incomplete.has(row.targetRef)) continue;
          const entry = subjects.get(row.targetRef);
          if (entry) {
            // An image rule on a subject whose new image isn't scanned yet: unknown, not fixed.
            // Keep the status (and the score) until the scan finishes and triggers a re-evaluation.
            if (entry.awaitingScan && isImageRule(row.ruleId)) continue;
            if ((row.status === "open" || row.status === "accepted") && !entry.violations.has(row.ruleId)) move(row, "fixed", "No longer violated");
          } else if (row.status === "open") {
            move(row, "removed", "No container for this subject any more");
          } else if (row.status === "accepted" && (!row.acceptedUntil || row.acceptedUntil <= now)) {
            move(row, "removed", "Acceptance expired while the subject was gone");
          }
        }

        if (transitions.length) writeAuditInTransaction(tx, transitionsAudit(envId, transitions), now);
      },
      { behavior: "immediate" },
    );
    return transitions;
  }

  /**
   * Reopen acceptances that expired, even for environments that are offline.
   * A subject still present (or unknown since startup) reopens; a gone one becomes removed.
   */
  sweepExpired(): Transition[] {
    const now = this.#now();
    const transitions: Transition[] = [];
    const expired = this.#db
      .select()
      .from(schema.findings)
      .where(eq(schema.findings.status, "accepted"))
      .all()
      .filter((r) => !r.acceptedUntil || r.acceptedUntil <= now);
    if (!expired.length) return transitions;
    const byEnv = new Map<string, FindingRow[]>();
    for (const r of expired) byEnv.set(r.environmentId, [...(byEnv.get(r.environmentId) ?? []), r]);
    for (const [envId, rows] of byEnv) {
      const state = this.#states.get(envId);
      const envTransitions: Transition[] = [];
      this.#db.transaction(
        (tx) => {
          for (const row of rows) {
            const gone = state?.evaluatedAt ? !state.subjects.has(row.targetRef) : false;
            const to: FindingStatus = gone ? "removed" : "open";
            const changed = tx
              .update(schema.findings)
              .set({ status: to, statusChangedAt: now, acceptedBy: null, reason: null, acceptedUntil: null, acceptedSecrets: null })
              .where(and(eq(schema.findings.id, row.id), eq(schema.findings.status, "accepted")))
              .run();
            if (changed.changes === 0) continue;
            tx.insert(schema.findingEvents)
              .values({ id: randomUUID(), findingId: row.id, at: now, fromStatus: "accepted", toStatus: to, actorId: null, reason: "Acceptance expired", acceptedUntil: null })
              .run();
            envTransitions.push({ findingId: row.id, ruleId: row.ruleId, subject: row.targetRef, from: "accepted", to });
          }
          if (envTransitions.length) writeAuditInTransaction(tx, transitionsAudit(envId, envTransitions), now);
        },
        { behavior: "immediate" },
      );
      transitions.push(...envTransitions);
    }
    return transitions;
  }

  // ---------------------------------------------------------------- scheduling

  /** Evaluate online environments now and every interval; follow their events. */
  start(): void {
    if (this.#timers.length) return;
    this.#stopped = false;
    const tick = () => {
      this.sweepExpired();
      for (const env of this.#environments.list()) {
        if (env.status === "online") void this.evaluate(env.id).catch((e: unknown) => this.#log(`[posture] ${(e as Error).message}`));
      }
    };
    const sync = () => void this.syncWatchers();
    const first = setTimeout(tick, 3_000);
    const every = setInterval(tick, this.#intervalMs);
    const watch = setInterval(sync, WATCH_SYNC_MS);
    for (const t of [first, every, watch]) t.unref();
    this.#timers = [first, every, watch];
    setTimeout(sync, 3_000).unref();
  }

  /** Start an events watcher for each online environment, stop the others. */
  async syncWatchers(): Promise<void> {
    if (this.#stopped) return;
    for (const envId of this.#states.keys()) if (!this.#environments.get(envId)) this.#states.delete(envId);
    const online = new Map(this.#environments.list().filter((e) => e.status === "online").map((e) => [e.id, e]));
    for (const [envId, w] of this.#watchers) {
      const env = online.get(envId);
      if (!env || env.endpoint !== w.endpoint) {
        this.#watchers.delete(envId);
        w.debouncer.cancel();
        w.changed.cancel();
        await w.watcher.stop();
      }
    }
    for (const env of online.values()) {
      if (this.#watchers.has(env.id)) continue;
      const debouncer = new Debouncer(() => void this.evaluate(env.id).catch(() => {}), this.#debounce);
      // Open pages learn quickly (not posture's 2 s quiet) that containers changed.
      const changed = new Debouncer(() => this.onContainersChanged(env.id), CHANGED_DEBOUNCE);
      const watcher = new EventWatcher({
        client: this.#clients.get(env),
        filters: { type: ["container"], event: [...WATCHED_EVENTS, ...STATE_EVENTS] },
        onEvent: ({ action }) => {
          if (isPostureEvent(action)) debouncer.trigger();
          changed.trigger();
        },
        // Events may have been missed while disconnected.
        onConnect: () => {
          debouncer.trigger();
          changed.trigger();
        },
        log: this.#log,
      });
      this.#watchers.set(env.id, { endpoint: env.endpoint, watcher, debouncer, changed });
      watcher.start();
    }
  }

  /** Re-evaluate soon (debounced with Docker events), e.g. after a scan finished. */
  schedule(envId: string): void {
    const w = this.#watchers.get(envId);
    if (w) w.debouncer.trigger();
    else void this.evaluate(envId).catch(() => {});
  }

  watcherConnected(envId: string): boolean {
    return this.#watchers.get(envId)?.watcher.connected ?? false;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    for (const t of this.#timers) clearTimeout(t);
    this.#timers = [];
    const watchers = [...this.#watchers.values()];
    this.#watchers.clear();
    for (const w of watchers) {
      w.debouncer.cancel();
      w.changed.cancel();
    }
    await Promise.all(watchers.map((w) => w.watcher.stop()));
    await Promise.allSettled([...this.#running.values()]);
  }

  forget(envId: string): void {
    this.#states.delete(envId);
    this.#pacers.delete(envId);
    const w = this.#watchers.get(envId);
    if (w) {
      this.#watchers.delete(envId);
      w.debouncer.cancel();
      w.changed.cancel();
      void w.watcher.stop();
    }
  }
}

export const isImageRule = (ruleId: string) => Boolean(RULES_BY_ID.get(ruleId)?.checkImage);

/** Why an acceptance ended before its date. null: it's from before 0.8.1, which didn't record what it was given for. */
function newSecretReason(uncovered: SecretRef[] | null): string {
  if (!uncovered?.length) return "The secrets found aren't the ones that were accepted";
  const [first] = uncovered;
  const more = uncovered.length - 1;
  return `${more ? "Secrets" : "A secret"} the acceptance doesn't cover: ${first?.ruleId} in ${first?.path}${more ? ` and ${more} more` : ""}`;
}

function addViolation(
  entry: SubjectState,
  ruleId: string,
  severity: Severity,
  detail: string,
  containers: LiveContainer[],
  found: { image: ImageOf | null; secrets: SecretRef[] | null } = { image: null, secrets: null },
) {
  const existing = entry.violations.get(ruleId);
  if (!existing) {
    entry.violations.set(ruleId, { severity, detail, containers: [...containers], ...found });
    return;
  }
  if (found.secrets) existing.secrets = secretRefs([...(existing.secrets ?? []), ...found.secrets]);
  if (rank(severity) < rank(existing.severity)) {
    existing.severity = severity;
    existing.detail = detail;
  }
  for (const c of containers) if (!existing.containers.some((e) => e.id === c.id)) existing.containers.push(c);
}

function transitionsAudit(envId: string, transitions: Transition[]) {
  return {
    action: "posture.transitions",
    userId: null,
    targetType: "environment",
    targetRef: envId,
    envId,
    ip: null,
    metadata: {
      count: transitions.length,
      transitions: transitions.slice(0, AUDIT_TRANSITIONS_CAP).map((t) => ({ ruleId: t.ruleId, subject: t.subject, from: t.from, to: t.to })),
      truncated: transitions.length > AUDIT_TRANSITIONS_CAP,
      actor: "system",
      outcome: "success",
    },
  };
}
