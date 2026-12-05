import { randomBytes, randomUUID } from "node:crypto";
import {
  and,
  asc,
  type Db,
  desc,
  eq,
  inArray,
  lt,
  lte,
  type NotificationChannelRow,
  type NotificationDeliveryRow,
  or,
  schema,
  sql,
} from "@rampart/db";
import {
  type ApiIssue,
  CHANNEL_CONFIG_SCHEMAS,
  CHANNEL_SECRET_SCHEMAS,
  CHANNEL_SECRETS,
  type ChannelType,
  type CreateChannelInput,
  type CreatedChannel,
  createChannelSchema,
  type DeliveryStatus,
  NOTIFICATION_EVENTS,
  type NotificationChannelView,
  type NotificationDeliveryView,
  type NotificationEventType,
  type NotificationPayload,
  type NotificationSettingsView,
  SEVERITY_RANK,
  type TestResult,
  type UpdateChannelInput,
} from "@rampart/shared";
import { AppError, errors } from "../../lib/errors.ts";
import type { OutboundGuard } from "../../lib/outbound/guard.ts";
import { allowlistEntryProblem } from "../../lib/outbound/ip.ts";
import { type SecretBox, SecretBoxError } from "../../lib/secret-box.ts";
import { writeAudit } from "../audit/service.ts";
import type { SettingsService } from "../settings/service.ts";
import { cleanError, describeFact, MAX_LINES, type NotificationFact } from "./facts.ts";
import { channelTarget, DeliveryError, type Message, type OpenChannel, type Outbound, send } from "./senders.ts";

/** Waits after the 1st, 2nd, … failed attempt; after the last one the delivery fails for good. */
export const RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000, 2 * 3_600_000];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** A server's Retry-After is honoured up to this. */
export const MAX_RETRY_AFTER_MS = 3_600_000;
/** Deliveries in a row that failed for good before the channel is paused. */
export const PAUSE_AFTER_FAILURES = 5;
/** A digest holds at most this many events; more start a new one. */
export const DIGEST_MAX_EVENTS = 500;
export const DELIVERIES_KEPT_PER_CHANNEL = 200;
export const RETENTION_MS = 30 * 24 * 3_600_000;
const SEND_CONCURRENCY = 4;
const CLAIM_BATCH = 20;

type Actor = { id: string | null };

export interface NotificationServiceDeps {
  db: Db;
  box: SecretBox;
  outbound: Outbound;
  guard: OutboundGuard;
  settings: SettingsService;
  /** BETTER_AUTH_URL: links in messages. null: no links. */
  publicUrl: string | null;
  environments: { get: (id: string) => { name: string } | undefined };
  now?: () => Date;
  log?: (message: string) => void;
  pollMs?: number;
}

const aad = (channelId: string, field: string) => `notification-channel:${channelId}:${field}`;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
/** Last 4 characters, only when that's a small part of the secret. */
const hint = (value: string) => (value.length >= 12 ? value.slice(-4) : "");

/** Replace every secret value (and its URL-encoded form) in text from elsewhere. */
export function scrubSecrets(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const s of secrets) {
    if (s.length < 4) continue;
    for (const form of new Set([s, encodeURIComponent(s)])) out = out.split(form).join("[secret]");
    // A URL secret's path (Discord/Slack tokens) is secret on its own too.
    try {
      const u = new URL(s);
      if (u.pathname.length > 8) out = out.split(u.pathname).join("[secret]");
    } catch {
      // not a URL
    }
  }
  return out;
}

export class NotificationService {
  readonly #db: Db;
  readonly #box: SecretBox;
  readonly #outbound: Outbound;
  readonly #guard: OutboundGuard;
  readonly #settings: SettingsService;
  readonly #publicUrl: string | null;
  readonly #environments: NotificationServiceDeps["environments"];
  readonly #now: () => Date;
  readonly #log: (message: string) => void;
  readonly #pollMs: number;
  #timer: NodeJS.Timeout | undefined;
  #ticking: Promise<void> | null = null;
  /** stop() was called: finish the batch in flight and send nothing more. */
  #halted = false;
  #lastPrune = 0;

  constructor(deps: NotificationServiceDeps) {
    this.#db = deps.db;
    this.#box = deps.box;
    this.#outbound = deps.outbound;
    this.#guard = deps.guard;
    this.#settings = deps.settings;
    this.#publicUrl = deps.publicUrl;
    this.#environments = deps.environments;
    this.#now = deps.now ?? (() => new Date());
    this.#log = deps.log ?? ((m) => console.log(m));
    this.#pollMs = deps.pollMs ?? 2_000;
  }

  // ---------------------------------------------------------------- Channels

  list(): NotificationChannelView[] {
    return this.#db
      .select()
      .from(schema.notificationChannels)
      .orderBy(asc(schema.notificationChannels.name))
      .all()
      .map((r) => this.#view(r));
  }

  get(id: string): NotificationChannelView {
    return this.#view(this.#require(id));
  }

  #require(id: string): NotificationChannelRow {
    const row = this.#db.select().from(schema.notificationChannels).where(eq(schema.notificationChannels.id, id)).get();
    if (!row) throw errors.notFound("Notification channel not found");
    return row;
  }

  #view(row: NotificationChannelRow): NotificationChannelView {
    const last = this.#db
      .select({ status: schema.notificationDeliveries.status, at: schema.notificationDeliveries.updatedAt, test: schema.notificationDeliveries.test })
      .from(schema.notificationDeliveries)
      .where(and(eq(schema.notificationDeliveries.channelId, row.id), inArray(schema.notificationDeliveries.status, ["sent", "failed"])))
      .orderBy(desc(schema.notificationDeliveries.updatedAt), desc(sql`rowid`))
      .get();
    let target = "";
    try {
      target = channelTarget(row.type, row.config, this.#openSecrets(row));
    } catch {
      target = "(secrets can't be decrypted: enter them again)";
    }
    const fields = CHANNEL_SECRETS[row.type] as Record<string, unknown>;
    return {
      id: row.id,
      type: row.type,
      name: row.name,
      enabled: row.enabled,
      target,
      config: row.config,
      secrets: Object.fromEntries(Object.keys(fields).map((f) => [f, { set: f in row.secrets, last4: row.secretHints[f] || null }])),
      events: row.events,
      environmentIds: row.environmentIds ?? null,
      minSeverity: row.minSeverity,
      digestMinutes: row.digestMinutes,
      paused: row.pausedAt ? { at: row.pausedAt.toISOString(), reason: row.pausedReason ?? "" } : null,
      consecutiveFailures: row.consecutiveFailures,
      lastDelivery: last ? { status: last.status, at: last.at.toISOString(), test: last.test } : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  #openSecrets(row: NotificationChannelRow): Record<string, string> {
    return Object.fromEntries(Object.entries(row.secrets).map(([field, sealed]) => [field, this.#box.open(sealed, aad(row.id, field))]));
  }

  #validateConfig(type: ChannelType, config: unknown): Record<string, unknown> {
    const parsed = CHANNEL_CONFIG_SCHEMAS[type].safeParse(config);
    if (!parsed.success) {
      throw errors.validation(parsed.error.issues.map((i) => ({ path: ["config", ...i.path.map(String)].join("."), message: i.message })));
    }
    return parsed.data as Record<string, unknown>;
  }

  /** Apply a secrets write (string: set, null: clear, absent: keep) to the plaintext map. */
  #applySecrets(type: ChannelType, current: Record<string, string>, input: Record<string, string | null>): { next: Record<string, string>; changed: string[] } {
    const fields = CHANNEL_SECRETS[type] as Record<string, { required: boolean }>;
    const schemas = CHANNEL_SECRET_SCHEMAS[type] as Record<string, { safeParse: (v: unknown) => { success: boolean; data?: string; error?: { issues: { message: string }[] } } }>;
    const issues: ApiIssue[] = [];
    const next = { ...current };
    const changed: string[] = [];
    for (const [field, value] of Object.entries(input)) {
      const def = fields[field];
      if (!def) {
        issues.push({ path: `secrets.${field}`, message: "Unknown field for this channel type" });
        continue;
      }
      if (value === null) {
        if (def.required) issues.push({ path: `secrets.${field}`, message: "Required" });
        else if (field in next) {
          delete next[field];
          changed.push(field);
        }
        continue;
      }
      const parsed = schemas[field]?.safeParse(value);
      if (!parsed?.success) {
        issues.push({ path: `secrets.${field}`, message: parsed?.error?.issues[0]?.message ?? "Invalid" });
        continue;
      }
      if (next[field] !== parsed.data) {
        next[field] = parsed.data ?? "";
        changed.push(field);
      }
    }
    if (issues.length) throw errors.validation(issues);
    return { next, changed };
  }

  #seal(id: string, secrets: Record<string, string>): { sealed: Record<string, string>; hints: Record<string, string> } {
    const sealed: Record<string, string> = {};
    const hints: Record<string, string> = {};
    for (const [field, value] of Object.entries(secrets)) {
      sealed[field] = this.#box.seal(value, aad(id, field));
      hints[field] = hint(value);
    }
    return { sealed, hints };
  }

  #validateEnvironments(ids: string[] | null): string[] | null {
    if (ids === null) return null;
    const unique = [...new Set(ids)];
    const unknown = unique.filter((id) => !this.#environments.get(id));
    if (unknown.length) throw errors.validation([{ path: "environmentIds", message: `Unknown environment: ${unknown.join(", ")}` }]);
    return unique;
  }

  create(raw: CreateChannelInput, actor: Actor): CreatedChannel {
    const parsed = createChannelSchema.safeParse(raw);
    if (!parsed.success) throw errors.validation(parsed.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })));
    const input = parsed.data;
    const id = randomUUID();
    const config = this.#validateConfig(input.type, input.config);
    const revealed: Record<string, string> = {};
    const secretsInput = { ...input.secrets };
    if (input.type === "webhook" && !secretsInput.signingSecret) {
      // Generated when not given: shown once, in this response.
      secretsInput.signingSecret = `whsec_${randomBytes(24).toString("base64url")}`;
      revealed.signingSecret = secretsInput.signingSecret;
    }
    const { next } = this.#applySecrets(input.type, {}, secretsInput);
    this.#requireSecrets(input.type, next);
    const { sealed, hints } = this.#seal(id, next);
    const now = this.#now();
    this.#db
      .insert(schema.notificationChannels)
      .values({
        id,
        type: input.type,
        name: input.name,
        enabled: input.enabled,
        config,
        secrets: sealed,
        secretHints: hints,
        events: [...new Set(input.events)],
        environmentIds: this.#validateEnvironments(input.environmentIds),
        minSeverity: input.minSeverity,
        digestMinutes: input.digestMinutes,
        consecutiveFailures: 0,
        createdBy: actor.id,
        updatedBy: actor.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return { channel: this.get(id), revealed };
  }

  #requireSecrets(type: ChannelType, secrets: Record<string, string>): void {
    const fields = CHANNEL_SECRETS[type] as Record<string, { required: boolean; label: string }>;
    const missing = Object.entries(fields).filter(([f, def]) => def.required && !secrets[f]);
    if (missing.length) throw errors.validation(missing.map(([f, def]) => ({ path: `secrets.${f}`, message: `Enter the ${def.label.toLowerCase()}` })));
  }

  /** Returns which fields changed (secret fields by name only). */
  update(id: string, input: UpdateChannelInput, actor: Actor): { channel: NotificationChannelView; changed: string[]; secretsChanged: string[] } {
    const row = this.#require(id);
    const changed: string[] = [];
    const set: Partial<NotificationChannelRow> = {};
    if (input.name !== undefined && input.name !== row.name) (set.name = input.name), changed.push("name");
    if (input.enabled !== undefined && input.enabled !== row.enabled) (set.enabled = input.enabled), changed.push("enabled");
    if (input.events !== undefined) (set.events = [...new Set(input.events)]), changed.push("events");
    if (input.environmentIds !== undefined) (set.environmentIds = this.#validateEnvironments(input.environmentIds)), changed.push("environmentIds");
    if (input.minSeverity !== undefined && input.minSeverity !== row.minSeverity) (set.minSeverity = input.minSeverity), changed.push("minSeverity");
    if (input.digestMinutes !== undefined && input.digestMinutes !== row.digestMinutes) (set.digestMinutes = input.digestMinutes), changed.push("digestMinutes");
    if (input.config !== undefined) (set.config = this.#validateConfig(row.type, input.config)), changed.push("config");
    let secretsChanged: string[] = [];
    if (input.secrets && Object.keys(input.secrets).length) {
      let current: Record<string, string>;
      try {
        current = this.#openSecrets(row);
      } catch (error) {
        if (!(error instanceof SecretBoxError)) throw error;
        current = {}; // Unreadable (key replaced): the write must provide every required secret again.
      }
      const applied = this.#applySecrets(row.type, current, input.secrets);
      this.#requireSecrets(row.type, applied.next);
      secretsChanged = applied.changed;
      if (secretsChanged.length) {
        const { sealed, hints } = this.#seal(id, applied.next);
        set.secrets = sealed;
        set.secretHints = hints;
      }
    }
    const now = this.#now();
    this.#db
      .update(schema.notificationChannels)
      .set({ ...set, updatedAt: now, updatedBy: actor.id })
      .where(eq(schema.notificationChannels.id, id))
      .run();
    // Turned off: what was waiting won't go out.
    if (set.enabled === false) this.#failQueued(id, "Channel disabled");
    return { channel: this.get(id), changed, secretsChanged };
  }

  remove(id: string, confirmName: string): NotificationChannelRow {
    const row = this.#require(id);
    if (confirmName !== row.name) throw errors.badRequest("Type the channel's name to delete it");
    this.#db.delete(schema.notificationChannels).where(eq(schema.notificationChannels.id, id)).run();
    return row;
  }

  resume(id: string, actor: Actor): NotificationChannelView {
    const row = this.#require(id);
    if (!row.pausedAt) throw errors.conflict("This channel isn't paused");
    this.#db
      .update(schema.notificationChannels)
      .set({ pausedAt: null, pausedReason: null, consecutiveFailures: 0, updatedAt: this.#now(), updatedBy: actor.id })
      .where(eq(schema.notificationChannels.id, id))
      .run();
    return this.get(id);
  }

  deliveries(id: string, limit = 50): NotificationDeliveryView[] {
    this.#require(id);
    return this.#db
      .select()
      .from(schema.notificationDeliveries)
      .where(eq(schema.notificationDeliveries.channelId, id))
      .orderBy(desc(schema.notificationDeliveries.createdAt), desc(sql`rowid`))
      .limit(limit)
      .all()
      .map(deliveryView);
  }

  // ---------------------------------------------------------------- Settings

  settingsView(): NotificationSettingsView {
    const paused = this.#db
      .select({ n: sql<number>`count(*)` })
      .from(schema.notificationChannels)
      .where(sql`${schema.notificationChannels.pausedAt} is not null`)
      .get();
    return {
      privateHosts: this.#settings.get("notifications.private_hosts"),
      publicUrl: this.#publicUrl,
      alwaysBlocked: this.#guard.describeProtected(),
      pausedChannels: paused?.n ?? 0,
    };
  }

  updateSettings(privateHosts: string[], actor: Actor): { before: string[]; after: string[] } {
    const before = this.#settings.get("notifications.private_hosts");
    const after = [...new Set(privateHosts.map((h) => h.trim().toLowerCase()))];
    const issues = after.flatMap((h, i) => {
      const problem = allowlistEntryProblem(h);
      return problem ? [{ path: `privateHosts.${i}`, message: problem }] : [];
    });
    if (issues.length) throw errors.validation(issues);
    this.#settings.update({ "notifications.private_hosts": after }, actor.id);
    return { before, after };
  }

  // ---------------------------------------------------------------- Events

  #link(path: string): string | null {
    if (!this.#publicUrl) return null;
    try {
      return new URL(path, this.#publicUrl).toString();
    } catch {
      return null;
    }
  }

  #userLookup = (id: string) =>
    this.#db.select({ name: schema.users.name, email: schema.users.email }).from(schema.users).where(eq(schema.users.id, id)).get() ?? null;

  /**
   * Record an event and queue it for every channel that wants it. Never
   * throws: a notification problem must not fail the action that caused it.
   */
  emit(fact: NotificationFact): void {
    try {
      this.#emit(fact);
    } catch (error) {
      this.#log(`[notifications] couldn't record ${fact.type}: ${(error as Error).message}`);
    }
  }

  #emit(fact: NotificationFact): void {
    const draft = describeFact(fact, { envName: (id) => this.#environments.get(id)?.name ?? null, user: this.#userLookup });
    const info = NOTIFICATION_EVENTS[draft.type];
    const channels = this.#db
      .select()
      .from(schema.notificationChannels)
      .all()
      .filter(
        (ch) =>
          ch.enabled &&
          !ch.pausedAt &&
          ch.events.includes(draft.type) &&
          SEVERITY_RANK[draft.severity] >= SEVERITY_RANK[ch.minSeverity] &&
          // The environment filter applies to events about one environment.
          (!draft.environment || ch.environmentIds === null || ch.environmentIds.includes(draft.environment.id)),
      );
    if (!channels.length) return;

    const now = this.#now();
    const payload: NotificationPayload = {
      id: randomUUID(),
      type: draft.type,
      severity: draft.severity,
      title: draft.title,
      summary: draft.summary,
      lines: draft.lines.slice(0, MAX_LINES),
      more: Math.max(0, draft.lines.length - MAX_LINES),
      environment: draft.environment,
      link: this.#link(draft.path),
      occurredAt: now.toISOString(),
      data: draft.data,
    };
    const urgent = info.urgent || draft.severity === "critical";
    let queued = 0;
    this.#db.transaction(
      (tx) => {
        let stored = false;
        for (const ch of channels) {
          const seen = tx
            .select({ lastAt: schema.notificationDedupe.lastAt })
            .from(schema.notificationDedupe)
            .where(and(eq(schema.notificationDedupe.channelId, ch.id), eq(schema.notificationDedupe.key, draft.dedupeKey)))
            .get();
          if (seen && now.getTime() - seen.lastAt.getTime() < draft.dedupeMs) continue;
          tx.insert(schema.notificationDedupe)
            .values({ channelId: ch.id, key: draft.dedupeKey, lastAt: now })
            .onConflictDoUpdate({ target: [schema.notificationDedupe.channelId, schema.notificationDedupe.key], set: { lastAt: now } })
            .run();
          if (!stored) {
            tx.insert(schema.notificationEvents)
              .values({ id: payload.id, type: draft.type, severity: draft.severity, environmentId: draft.environment?.id ?? null, dedupeKey: draft.dedupeKey, payload, createdAt: now })
              .run();
            stored = true;
          }
          queued += 1;
          if (ch.digestMinutes > 0 && !urgent) {
            const open = tx
              .select()
              .from(schema.notificationDeliveries)
              .where(and(eq(schema.notificationDeliveries.channelId, ch.id), eq(schema.notificationDeliveries.status, "collecting")))
              .orderBy(desc(schema.notificationDeliveries.createdAt))
              .get();
            if (open && open.eventIds.length < DIGEST_MAX_EVENTS) {
              const eventIds = [...open.eventIds, payload.id];
              tx.update(schema.notificationDeliveries)
                .set({ eventIds, eventTypes: [...new Set([...open.eventTypes, draft.type])], title: `Digest: ${eventIds.length} events`, updatedAt: now })
                .where(eq(schema.notificationDeliveries.id, open.id))
                .run();
              continue;
            }
            tx.insert(schema.notificationDeliveries)
              .values({ id: randomUUID(), channelId: ch.id, status: "collecting", eventIds: [payload.id], eventTypes: [draft.type], title: "Digest: 1 event", nextAttemptAt: new Date(now.getTime() + ch.digestMinutes * 60_000), createdAt: now, updatedAt: now })
              .run();
            continue;
          }
          tx.insert(schema.notificationDeliveries)
            .values({ id: randomUUID(), channelId: ch.id, status: "pending", eventIds: [payload.id], eventTypes: [draft.type], title: draft.title, nextAttemptAt: now, createdAt: now, updatedAt: now })
            .run();
        }
      },
      { behavior: "immediate" },
    );
    if (queued) this.#kick();
  }

  // ---------------------------------------------------------------- Delivery

  start(): void {
    if (this.#timer) return;
    this.#halted = false;
    // A crash or restart mid-send: try those again.
    this.#db
      .update(schema.notificationDeliveries)
      .set({ status: "pending", updatedAt: this.#now() })
      .where(eq(schema.notificationDeliveries.status, "sending"))
      .run();
    this.#timer = setInterval(() => void this.tick(), this.#pollMs);
    this.#timer.unref();
    this.#kick();
  }

  /** Stop sending; a send in flight gets up to `graceMs` (rows left "sending" are retried after a restart). */
  async stop(graceMs = 3_000): Promise<void> {
    this.#halted = true;
    clearInterval(this.#timer);
    this.#timer = undefined;
    if (this.#ticking) await Promise.race([this.#ticking, new Promise((r) => setTimeout(r, graceMs).unref())]);
  }

  #kick(): void {
    // Only once started (tests tick by hand).
    if (!this.#timer || this.#halted) return;
    setImmediate(() => void this.tick());
  }

  /** Send what's due. Runs one at a time; tests call it directly. */
  tick(): Promise<void> {
    if (this.#ticking) return this.#ticking;
    this.#ticking = this.#tick().finally(() => {
      this.#ticking = null;
    });
    return this.#ticking;
  }

  async #tick(): Promise<void> {
    for (;;) {
      const now = this.#now();
      const due = this.#db
        .select()
        .from(schema.notificationDeliveries)
        .where(and(or(eq(schema.notificationDeliveries.status, "pending"), eq(schema.notificationDeliveries.status, "collecting")), lte(schema.notificationDeliveries.nextAttemptAt, now)))
        .orderBy(asc(schema.notificationDeliveries.nextAttemptAt))
        .limit(CLAIM_BATCH)
        .all();
      if (!due.length) break;
      for (const d of due) {
        this.#db
          .update(schema.notificationDeliveries)
          .set({ status: "sending", attempts: d.attempts + 1, updatedAt: now })
          .where(eq(schema.notificationDeliveries.id, d.id))
          .run();
      }
      const queue = [...due];
      await Promise.all(
        Array.from({ length: Math.min(SEND_CONCURRENCY, queue.length) }, async () => {
          for (let d = queue.shift(); d; d = queue.shift()) await this.#deliver({ ...d, attempts: d.attempts + 1 });
        }),
      );
      if (this.#halted) break;
    }
    this.#prune();
  }

  async #deliver(d: NotificationDeliveryRow): Promise<void> {
    const row = this.#db.select().from(schema.notificationChannels).where(eq(schema.notificationChannels.id, d.channelId)).get();
    if (!row) return; // deleted meanwhile (cascade removed the delivery)
    if (!row.enabled || row.pausedAt) {
      this.#finish(d.id, "failed", { error: row.pausedAt ? "Channel paused" : "Channel disabled" });
      return;
    }
    const events = this.#events(d.eventIds);
    if (!events.length) {
      this.#finish(d.id, "failed", { error: "The events expired before they could be sent" });
      return;
    }
    let secrets: Record<string, string> = {};
    let result: { ok: true; status: number | null } | { ok: false; error: string; retryable: boolean; status: number | null; retryAfterMs: number | null };
    try {
      secrets = this.#openSecrets(row);
      const msg: Message = { id: d.id, kind: events.length > 1 ? "digest" : "event", events, sentAt: this.#now() };
      const sent = await send(this.#open(row, secrets), msg, this.#outbound);
      result = { ok: true, status: sent.status };
    } catch (error) {
      result = failureOf(error);
    }
    const now = this.#now();
    if (result.ok) {
      this.#finish(d.id, "sent", { responseStatus: result.status });
      this.#db.update(schema.notificationChannels).set({ consecutiveFailures: 0 }).where(eq(schema.notificationChannels.id, row.id)).run();
      return;
    }
    const error = scrubSecrets(cleanError(result.error), Object.values(secrets));
    if (result.retryable && d.attempts < MAX_ATTEMPTS) {
      const scheduled = RETRY_DELAYS_MS[d.attempts - 1] ?? RETRY_DELAYS_MS.at(-1) ?? 60_000;
      const wait = Math.max(scheduled, Math.min(result.retryAfterMs ?? 0, MAX_RETRY_AFTER_MS));
      this.#db
        .update(schema.notificationDeliveries)
        .set({ status: "pending", nextAttemptAt: new Date(now.getTime() + wait), error, responseStatus: result.status, updatedAt: now })
        .where(eq(schema.notificationDeliveries.id, d.id))
        .run();
      return;
    }
    this.#finish(d.id, "failed", { error, responseStatus: result.status });
    this.#countFailure(row, error);
  }

  #countFailure(row: NotificationChannelRow, error: string): void {
    const failures = row.consecutiveFailures + 1;
    const now = this.#now();
    if (failures < PAUSE_AFTER_FAILURES) {
      this.#db.update(schema.notificationChannels).set({ consecutiveFailures: failures }).where(eq(schema.notificationChannels.id, row.id)).run();
      return;
    }
    const reason = `${failures} deliveries in a row failed. Last error: ${error}`;
    this.#db
      .update(schema.notificationChannels)
      .set({ consecutiveFailures: failures, pausedAt: now, pausedReason: reason.slice(0, 600) })
      .where(eq(schema.notificationChannels.id, row.id))
      .run();
    this.#failQueued(row.id, "Channel paused");
    // A change nobody made by hand: a system row in the audit log.
    writeAudit(this.#db, {
      action: "notifications.channel_pause",
      userId: null,
      targetType: "notification_channel",
      targetRef: row.id,
      envId: null,
      ip: null,
      metadata: { actor: "system", outcome: "success", name: row.name, type: row.type, failures, lastError: error },
    });
    this.#log(`[notifications] paused ${JSON.stringify(row.name)} after ${failures} failed deliveries`);
    // Tell the other channels (this one is paused, so it isn't among them).
    this.emit({ type: "notifications.channel_paused", channelId: row.id, channelName: row.name, failures, lastError: error });
  }

  #failQueued(channelId: string, error: string): void {
    const now = this.#now();
    this.#db
      .update(schema.notificationDeliveries)
      .set({ status: "failed", error, finishedAt: now, updatedAt: now, nextAttemptAt: null })
      .where(and(eq(schema.notificationDeliveries.channelId, channelId), inArray(schema.notificationDeliveries.status, ["pending", "collecting"])))
      .run();
  }

  #finish(id: string, status: Extract<DeliveryStatus, "sent" | "failed">, extra: { error?: string; responseStatus?: number | null }): void {
    const now = this.#now();
    this.#db
      .update(schema.notificationDeliveries)
      .set({ status, error: extra.error ?? null, responseStatus: extra.responseStatus ?? null, finishedAt: now, updatedAt: now, nextAttemptAt: null })
      .where(eq(schema.notificationDeliveries.id, id))
      .run();
  }

  #events(ids: string[]): NotificationPayload[] {
    if (!ids.length) return [];
    const rows = this.#db.select().from(schema.notificationEvents).where(inArray(schema.notificationEvents.id, ids)).all();
    const byId = new Map(rows.map((r) => [r.id, r.payload]));
    return ids.map((id) => byId.get(id)).filter((p): p is NotificationPayload => p !== undefined);
  }

  #open(row: NotificationChannelRow, secrets: Record<string, string>): OpenChannel {
    return { id: row.id, type: row.type, name: row.name, config: row.config as OpenChannel["config"], secrets };
  }

  /** Send a test message now (no retries, no failure counting). */
  async test(id: string, actor: Actor): Promise<TestResult & { error: string | null }> {
    const row = this.#require(id);
    const now = this.#now();
    const deliveryId = randomUUID();
    this.#db
      .insert(schema.notificationDeliveries)
      .values({ id: deliveryId, channelId: id, status: "sending", test: true, eventIds: [], eventTypes: [], title: "Test message", attempts: 1, nextAttemptAt: null, createdAt: now, updatedAt: now })
      .run();
    const who = actor.id ? this.#userLookup(actor.id) : null;
    const event: NotificationPayload = {
      id: randomUUID(),
      type: "notifications.test",
      severity: "low",
      title: `Test message for ${row.name}`,
      summary: `${who ? `${who.name} sent` : "Sent"} this test from Rampart. If you can read it, ${row.name} works.`,
      lines: [],
      more: 0,
      environment: null,
      link: this.#link(`/settings/notifications/${id}`),
      occurredAt: now.toISOString(),
      data: {},
    };
    let secrets: Record<string, string> = {};
    let error: string | null = null;
    let status: number | null = null;
    try {
      secrets = this.#openSecrets(row);
      const sent = await send(this.#open(row, secrets), { id: deliveryId, kind: "test", events: [event], sentAt: now }, this.#outbound);
      status = sent.status;
    } catch (e) {
      const f = failureOf(e);
      error = scrubSecrets(cleanError(f.error), Object.values(secrets));
      status = f.status;
    }
    if (error === null) this.#finish(deliveryId, "sent", { responseStatus: status });
    else this.#finish(deliveryId, "failed", { error, responseStatus: status });
    const delivery = this.#db.select().from(schema.notificationDeliveries).where(eq(schema.notificationDeliveries.id, deliveryId)).get();
    if (!delivery) throw new AppError(500, "internal", "The test delivery disappeared");
    return { ok: error === null, delivery: deliveryView(delivery), error };
  }

  /** Old deliveries, events and dedupe keys (hourly). */
  #prune(): void {
    const now = this.#now().getTime();
    if (now - this.#lastPrune < 3_600_000) return;
    this.#lastPrune = now;
    const cutoff = new Date(now - RETENTION_MS);
    this.#db.transaction((tx) => {
      tx.delete(schema.notificationDeliveries)
        .where(and(inArray(schema.notificationDeliveries.status, ["sent", "failed"]), lt(schema.notificationDeliveries.createdAt, cutoff)))
        .run();
      // At most DELIVERIES_KEPT_PER_CHANNEL finished rows per channel.
      tx.run(sql`DELETE FROM notification_deliveries WHERE status IN ('sent', 'failed') AND id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY created_at DESC, rowid DESC) AS n
          FROM notification_deliveries WHERE status IN ('sent', 'failed')
        ) WHERE n > ${DELIVERIES_KEPT_PER_CHANNEL})`);
      tx.run(sql`DELETE FROM notification_events WHERE created_at < ${cutoff.getTime()} AND NOT EXISTS (
        SELECT 1 FROM notification_deliveries d, json_each(d.event_ids) e
        WHERE d.status IN ('pending', 'collecting', 'sending') AND e.value = notification_events.id)`);
      tx.delete(schema.notificationDedupe).where(lt(schema.notificationDedupe.lastAt, new Date(now - 7 * 24 * 3_600_000))).run();
    });
  }

  /** Force the next tick to prune (tests). */
  pruneNow(): void {
    this.#lastPrune = 0;
    this.#prune();
  }
}

function failureOf(error: unknown): { ok: false; error: string; retryable: boolean; status: number | null; retryAfterMs: number | null } {
  if (error instanceof DeliveryError) return { ok: false, error: error.message, retryable: error.retryable, status: error.status, retryAfterMs: error.retryAfterMs };
  if (error instanceof SecretBoxError) return { ok: false, error: error.message, retryable: false, status: null, retryAfterMs: null };
  return { ok: false, error: `Unexpected error: ${(error as Error).message}`, retryable: true, status: null, retryAfterMs: null };
}

function deliveryView(r: NotificationDeliveryRow): NotificationDeliveryView {
  return {
    id: r.id,
    status: r.status,
    test: r.test,
    title: r.title,
    eventTypes: r.eventTypes as NotificationEventType[],
    eventCount: r.eventIds.length,
    attempts: r.attempts,
    responseStatus: r.responseStatus,
    error: r.error,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    nextAttemptAt: iso(r.nextAttemptAt),
    finishedAt: iso(r.finishedAt),
  };
}
