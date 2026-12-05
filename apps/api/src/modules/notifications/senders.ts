import { createHmac } from "node:crypto";
import {
  type ChannelConfig,
  type ChannelType,
  type FindingSeverity,
  type NotificationPayload,
  SEVERITY_RANK,
  SIGNATURE_HEADER,
  WEBHOOK_SCHEMA,
} from "@rampart/shared";
import { OutboundError, type OutboundRequest, type OutboundResponse } from "../../lib/outbound/http.ts";
import type { SmtpMessage } from "../../lib/outbound/smtp.ts";

/** How messages leave Rampart (the guarded HTTP client and SMTP in production, fakes in tests). */
export interface Outbound {
  request: (req: OutboundRequest) => Promise<OutboundResponse>;
  sendMail: (msg: SmtpMessage) => Promise<{ response: string }>;
}

/** A channel with its secrets opened, for the length of one send. */
export interface OpenChannel<T extends ChannelType = ChannelType> {
  id: string;
  type: T;
  name: string;
  config: ChannelConfig<T>;
  secrets: Record<string, string>;
}

export interface Message {
  /** The delivery id (X-Rampart-Delivery). */
  id: string;
  kind: "event" | "digest" | "test";
  events: NotificationPayload[];
  sentAt: Date;
}

/** A send that failed. `retryable`: worth another attempt later; `retryAfterMs`: the server asked to wait. */
export class DeliveryError extends Error {
  readonly retryable: boolean;
  readonly status: number | null;
  readonly retryAfterMs: number | null;
  constructor(message: string, opts: { retryable: boolean; status?: number | null; retryAfterMs?: number | null }) {
    super(message);
    this.name = "DeliveryError";
    this.retryable = opts.retryable;
    this.status = opts.status ?? null;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}

export interface SendResult {
  status: number | null;
}

// ---------------------------------------------------------------- Rendering

const SEVERITY_LABEL: Record<FindingSeverity, string> = { critical: "CRITICAL", high: "HIGH", medium: "MEDIUM", low: "LOW" };
/** Discord embed colours: the severity tokens (the label is always in the text too). */
const SEVERITY_COLOR: Record<FindingSeverity, number> = { critical: 0xf2777a, high: 0xf0a35e, medium: 0xe3c55b, low: 0x6fa8ff };

export function worstSeverity(events: NotificationPayload[]): FindingSeverity {
  return events.reduce<FindingSeverity>((worst, e) => (SEVERITY_RANK[e.severity] > SEVERITY_RANK[worst] ? e.severity : worst), "low");
}

export function headline(msg: Message): string {
  const [first] = msg.events;
  if (msg.events.length === 1 && first) return `[${SEVERITY_LABEL[first.severity]}] ${first.title}`;
  const counts = new Map<FindingSeverity, number>();
  for (const e of msg.events) counts.set(e.severity, (counts.get(e.severity) ?? 0) + 1);
  const parts = (["critical", "high", "medium", "low"] as const).filter((s) => counts.get(s)).map((s) => `${counts.get(s)} ${s}`);
  return `[${SEVERITY_LABEL[worstSeverity(msg.events)]}] Rampart digest: ${msg.events.length} events (${parts.join(", ")})`;
}

function eventText(e: NotificationPayload, opts: { link: boolean }): string {
  const lines = [e.summary];
  if (e.environment) lines.push(`Environment: ${e.environment.name}`);
  for (const l of e.lines) lines.push(`- ${l}`);
  if (e.more) lines.push(`- and ${e.more} more`);
  if (opts.link && e.link) lines.push(e.link);
  return lines.join("\n");
}

/** Plain-text body (email, ntfy, Gotify). */
export function plainText(msg: Message, maxChars = 3800): string {
  const single = msg.events.length === 1;
  const blocks = msg.events.map((e) => (single ? eventText(e, { link: true }) : `[${SEVERITY_LABEL[e.severity]}] ${e.title}\n${eventText(e, { link: true })}`));
  return truncate(blocks.join("\n\n"), maxChars);
}

const truncate = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const escapeSlack = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------------------------------------------------------------- HTTP answers

function retryAfter(res: OutboundResponse, json: unknown): number | null {
  const tg = (json as { parameters?: { retry_after?: unknown } } | null)?.parameters?.retry_after;
  if (typeof tg === "number") return tg * 1000;
  const header = res.headers["retry-after"];
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

function check(res: OutboundResponse, opts: { okBody?: (json: unknown) => boolean } = {}): SendResult {
  let json: unknown = null;
  try {
    json = res.body ? JSON.parse(res.body) : null;
  } catch {
    json = null;
  }
  if (res.status >= 200 && res.status < 300 && (!opts.okBody || opts.okBody(json))) return { status: res.status };
  const detail = (json as { description?: unknown; message?: unknown; error?: unknown } | null) ?? null;
  const text = typeof detail?.description === "string" ? detail.description : typeof detail?.message === "string" ? detail.message : typeof detail?.error === "string" ? detail.error : res.body;
  const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
  throw new DeliveryError(`HTTP ${res.status}${text ? `: ${truncate(text.replace(/\s+/g, " ").trim(), 200)}` : ""}`, { retryable, status: res.status, retryAfterMs: retryAfter(res, json) });
}

async function post(outbound: Outbound, req: OutboundRequest): Promise<OutboundResponse> {
  try {
    return await outbound.request({ method: "POST", ...req });
  } catch (error) {
    if (error instanceof OutboundError) throw new DeliveryError(error.message, { retryable: error.retryable });
    throw error;
  }
}

// ---------------------------------------------------------------- Channels

/** Webhook signature: HMAC-SHA256 over "<unix seconds>.<body>", hex (Stripe-style, replay-resistant). */
export function signWebhook(secret: string, timestamp: number, body: string): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

export function webhookBody(msg: Message): string {
  return JSON.stringify({ schema: WEBHOOK_SCHEMA, kind: msg.kind, id: msg.id, sentAt: msg.sentAt.toISOString(), events: msg.events });
}

async function sendWebhook(ch: OpenChannel<"webhook">, msg: Message, outbound: Outbound): Promise<SendResult> {
  const body = webhookBody(msg);
  const t = Math.floor(msg.sentAt.getTime() / 1000);
  const res = await post(outbound, {
    url: ch.secrets.url ?? "",
    body,
    headers: {
      "content-type": "application/json",
      "x-rampart-event": msg.events.length === 1 ? (msg.events[0]?.type ?? msg.kind) : msg.kind,
      "x-rampart-delivery": msg.id,
      [SIGNATURE_HEADER.toLowerCase()]: signWebhook(ch.secrets.signingSecret ?? "", t, body),
    },
  });
  return check(res);
}

export function slackBody(msg: Message): unknown {
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: `*${escapeSlack(headline(msg))}*` } }];
  for (const e of msg.events.slice(0, 20)) {
    const lines = [escapeSlack(msg.events.length > 1 ? `[${SEVERITY_LABEL[e.severity]}] ${e.title}: ${e.summary}` : e.summary)];
    for (const l of e.lines.slice(0, 10)) lines.push(`• ${escapeSlack(l)}`);
    const more = e.more + Math.max(0, e.lines.length - 10);
    if (more) lines.push(`• and ${more} more`);
    if (e.link) lines.push(`<${e.link}|Open in Rampart>`);
    blocks.push({ type: "section", text: { type: "mrkdwn", text: truncate(lines.join("\n"), 2900) } });
    if (e.environment) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `Environment: ${escapeSlack(e.environment.name)} · ${e.severity}` }] });
  }
  if (msg.events.length > 20) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `and ${msg.events.length - 20} more events` }] });
  return { text: headline(msg), blocks };
}

async function sendSlack(ch: OpenChannel<"slack">, msg: Message, outbound: Outbound): Promise<SendResult> {
  const res = await post(outbound, { url: ch.secrets.webhookUrl ?? "", body: JSON.stringify(slackBody(msg)), headers: { "content-type": "application/json" } });
  return check(res);
}

export function discordBody(msg: Message): unknown {
  const embeds = msg.events.slice(0, 10).map((e) => {
    const lines = [e.summary, ...e.lines.slice(0, 15).map((l) => `• ${l}`)];
    const more = e.more + Math.max(0, e.lines.length - 15);
    if (more) lines.push(`• and ${more} more`);
    return {
      title: truncate(`[${SEVERITY_LABEL[e.severity]}] ${e.title}`, 256),
      description: truncate(lines.join("\n"), 4000),
      ...(e.link ? { url: e.link } : {}),
      color: SEVERITY_COLOR[e.severity],
      footer: { text: truncate(`${e.severity}${e.environment ? ` · ${e.environment.name}` : ""}`, 200) },
      timestamp: e.occurredAt,
    };
  });
  return {
    username: "Rampart",
    content: truncate(msg.events.length > 10 ? `${headline(msg)} (first 10 shown)` : headline(msg), 2000),
    embeds,
    // Names come from users: never let them ping @everyone or a role.
    allowed_mentions: { parse: [] },
  };
}

async function sendDiscord(ch: OpenChannel<"discord">, msg: Message, outbound: Outbound): Promise<SendResult> {
  const res = await post(outbound, { url: ch.secrets.webhookUrl ?? "", body: JSON.stringify(discordBody(msg)), headers: { "content-type": "application/json" } });
  return check(res);
}

const NTFY_PRIORITY: Record<FindingSeverity, number> = { critical: 5, high: 4, medium: 3, low: 2 };

export function ntfyBody(ch: OpenChannel<"ntfy">, msg: Message): unknown {
  const severity = worstSeverity(msg.events);
  const link = msg.events.length === 1 ? msg.events[0]?.link : null;
  return {
    topic: ch.secrets.topic,
    title: truncate(headline(msg), 250),
    message: plainText({ ...msg, events: msg.events.map((e) => (msg.events.length === 1 ? { ...e, link: null } : e)) }, 3800),
    priority: NTFY_PRIORITY[severity],
    tags: ["rampart", severity],
    ...(link ? { click: link } : {}),
  };
}

async function sendNtfy(ch: OpenChannel<"ntfy">, msg: Message, outbound: Outbound): Promise<SendResult> {
  const url = new URL(ch.config.serverUrl);
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  const res = await post(outbound, {
    url: url.toString(),
    body: JSON.stringify(ntfyBody(ch, msg)),
    headers: { "content-type": "application/json", ...(ch.secrets.token ? { authorization: `Bearer ${ch.secrets.token}` } : {}) },
    sensitiveHeaders: ["authorization"],
  });
  return check(res);
}

const GOTIFY_PRIORITY: Record<FindingSeverity, number> = { critical: 10, high: 8, medium: 5, low: 2 };

export function gotifyBody(msg: Message): unknown {
  const link = msg.events.length === 1 ? msg.events[0]?.link : null;
  return {
    title: truncate(headline(msg), 250),
    message: plainText(msg, 3800),
    priority: GOTIFY_PRIORITY[worstSeverity(msg.events)],
    extras: {
      "client::display": { contentType: "text/plain" },
      ...(link ? { "client::notification": { click: { url: link } } } : {}),
    },
  };
}

async function sendGotify(ch: OpenChannel<"gotify">, msg: Message, outbound: Outbound): Promise<SendResult> {
  const url = new URL(ch.config.serverUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/message`;
  const res = await post(outbound, {
    url: url.toString(),
    body: JSON.stringify(gotifyBody(msg)),
    headers: { "content-type": "application/json", "x-gotify-key": ch.secrets.token ?? "" },
    sensitiveHeaders: ["x-gotify-key"],
  });
  return check(res);
}

export function telegramText(msg: Message): string {
  const parts = [`<b>${escapeHtml(headline(msg))}</b>`];
  for (const e of msg.events.slice(0, 20)) {
    const lines = [msg.events.length > 1 ? `<b>${escapeHtml(e.title)}</b>\n${escapeHtml(e.summary)}` : escapeHtml(e.summary)];
    for (const l of e.lines.slice(0, 10)) lines.push(`• ${escapeHtml(l)}`);
    const more = e.more + Math.max(0, e.lines.length - 10);
    if (more) lines.push(`• and ${more} more`);
    if (e.link) lines.push(`<a href="${escapeHtml(e.link)}">Open in Rampart</a>`);
    parts.push(lines.join("\n"));
  }
  if (msg.events.length > 20) parts.push(`and ${msg.events.length - 20} more events`);
  // Telegram's limit is 4096 characters; cut on a block boundary so no tag is left open.
  let out = "";
  for (const p of parts) {
    if (out.length + p.length + 2 > 4000) {
      out += "\n\n…";
      break;
    }
    out += (out ? "\n\n" : "") + p;
  }
  return out;
}

async function sendTelegram(ch: OpenChannel<"telegram">, msg: Message, outbound: Outbound): Promise<SendResult> {
  const res = await post(outbound, {
    url: `https://api.telegram.org/bot${ch.secrets.botToken ?? ""}/sendMessage`,
    body: JSON.stringify({ chat_id: ch.config.chatId, text: telegramText(msg), parse_mode: "HTML", link_preview_options: { is_disabled: true } }),
    headers: { "content-type": "application/json" },
  });
  return check(res, { okBody: (json) => (json as { ok?: unknown } | null)?.ok === true });
}

export function emailContent(msg: Message): { subject: string; text: string; html: string } {
  const subject = truncate(headline(msg), 200);
  const text = `${plainText(msg, 100_000)}\n\n-- \nSent by Rampart. Change what you receive in Settings → Notifications.`;
  const html = [
    `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,sans-serif;font-size:14px;color:#111">`,
    `<p><strong>${escapeHtml(subject)}</strong></p>`,
    ...msg.events.map((e) => {
      const items = [...e.lines.map((l) => `<li>${escapeHtml(l)}</li>`), ...(e.more ? [`<li>and ${e.more} more</li>`] : [])];
      return [
        msg.events.length > 1 ? `<p><strong>[${SEVERITY_LABEL[e.severity]}] ${escapeHtml(e.title)}</strong></p>` : "",
        `<p>${escapeHtml(e.summary)}</p>`,
        e.environment ? `<p>Environment: ${escapeHtml(e.environment.name)}</p>` : "",
        items.length ? `<ul>${items.join("")}</ul>` : "",
        e.link ? `<p><a href="${escapeHtml(e.link)}">Open in Rampart</a></p>` : "",
      ].join("");
    }),
    `<p style="color:#666;font-size:12px">Sent by Rampart. Change what you receive in Settings → Notifications.</p>`,
    `</body></html>`,
  ].join("");
  return { subject, text, html };
}

async function sendEmail(ch: OpenChannel<"email">, msg: Message, outbound: Outbound): Promise<SendResult> {
  const content = emailContent(msg);
  try {
    await outbound.sendMail({
      host: ch.config.host,
      port: ch.config.port,
      security: ch.config.security,
      username: ch.config.username,
      password: ch.secrets.password,
      from: ch.config.from,
      to: ch.config.to,
      ...content,
    });
  } catch (error) {
    if (error instanceof OutboundError) throw new DeliveryError(error.message, { retryable: error.retryable });
    throw error;
  }
  return { status: null };
}

export function send(ch: OpenChannel, msg: Message, outbound: Outbound): Promise<SendResult> {
  switch (ch.type) {
    case "webhook":
      return sendWebhook(ch as OpenChannel<"webhook">, msg, outbound);
    case "slack":
      return sendSlack(ch as OpenChannel<"slack">, msg, outbound);
    case "discord":
      return sendDiscord(ch as OpenChannel<"discord">, msg, outbound);
    case "ntfy":
      return sendNtfy(ch as OpenChannel<"ntfy">, msg, outbound);
    case "gotify":
      return sendGotify(ch as OpenChannel<"gotify">, msg, outbound);
    case "telegram":
      return sendTelegram(ch as OpenChannel<"telegram">, msg, outbound);
    case "email":
      return sendEmail(ch as OpenChannel<"email">, msg, outbound);
  }
}

/** Where a channel sends, for display: never a secret (webhook paths and tokens are). */
export function channelTarget(type: ChannelType, config: Record<string, unknown>, secrets: Record<string, string>): string {
  const host = (u: string | undefined) => {
    try {
      return u ? new URL(u).host : "";
    } catch {
      return "";
    }
  };
  switch (type) {
    case "webhook":
      return host(secrets.url);
    case "slack":
      return "hooks.slack.com";
    case "discord":
      return host(secrets.webhookUrl) || "discord.com";
    case "ntfy":
    case "gotify":
      return host(config.serverUrl as string | undefined);
    case "telegram":
      return `Telegram chat ${String(config.chatId ?? "")}`;
    case "email": {
      const to = Array.isArray(config.to) ? config.to.length : 0;
      return `${String(config.host ?? "")}:${String(config.port ?? "")} → ${to} recipient${to === 1 ? "" : "s"}`;
    }
  }
}
