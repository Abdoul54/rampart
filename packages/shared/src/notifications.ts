import { z } from "zod";
import { emailSchema } from "./auth.ts";
import { FINDING_SEVERITIES, type FindingSeverity } from "./posture.ts";

/**
 * Notifications: channels (where messages go), events (what happened), and
 * deliveries (each attempt to tell a channel). Channel secrets (webhook URLs,
 * tokens, the SMTP password) are write-only: the API only ever says whether
 * one is set and its last 4 characters.
 */

// ---------------------------------------------------------------- Events

export const NOTIFICATION_EVENT_TYPES = [
  "finding.new",
  "cve.fixable_critical",
  "image.secret",
  "deploy.blocked",
  "policy.break_glass",
  "policy.weakened",
  "audit.chain_failed",
  "environment.offline",
  "environment.online",
  "scanner.db_update_failed",
  "security.admin_grant",
  "security.2fa_reset",
  "security.user_disabled",
  "security.failed_logins",
  "agent.new_address",
  "notifications.channel_paused",
] as const;
export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];
export const notificationEventTypeSchema = z.enum(NOTIFICATION_EVENT_TYPES);

export const NOTIFICATION_GROUPS = ["findings", "policy", "integrity", "operations", "access"] as const;
export type NotificationGroup = (typeof NOTIFICATION_GROUPS)[number];

export const NOTIFICATION_GROUP_LABELS: Record<NotificationGroup, string> = {
  findings: "Findings and vulnerabilities",
  policy: "Policies and deploys",
  integrity: "Audit integrity",
  operations: "Operations",
  access: "Access and accounts",
};

export interface NotificationEventInfo {
  label: string;
  description: string;
  group: NotificationGroup;
  /** Severity it's sent with (finding.new: the findings' own, critical or high). */
  severity: FindingSeverity;
  /** Belongs to one environment (the channel's environment filter applies). */
  scoped: boolean;
  /** Never held for a digest: sent as soon as it happens. */
  urgent: boolean;
}

export const NOTIFICATION_EVENTS: Record<NotificationEventType, NotificationEventInfo> = {
  "finding.new": {
    label: "New critical or high finding",
    description: "A posture rule found a new critical or high problem on a container or stack.",
    group: "findings",
    severity: "high",
    scoped: true,
    urgent: false,
  },
  "cve.fixable_critical": {
    label: "New fixable critical CVE",
    description: "A scan found a critical vulnerability with a fixed version available.",
    group: "findings",
    severity: "critical",
    scoped: true,
    urgent: false,
  },
  "image.secret": {
    label: "Secret found in an image",
    description: "A scan found a secret (key, token, password) baked into an image layer.",
    group: "findings",
    severity: "high",
    scoped: true,
    urgent: false,
  },
  "deploy.blocked": {
    label: "Deploy blocked by policy",
    description: "A stack deploy was refused by its blocking policy.",
    group: "policy",
    severity: "high",
    scoped: true,
    urgent: false,
  },
  "policy.break_glass": {
    label: "Break-glass override used",
    description: "An admin deployed past a blocking policy with a reason.",
    group: "policy",
    severity: "high",
    scoped: true,
    urgent: false,
  },
  "policy.weakened": {
    label: "Policy weakened",
    description: "A stack or environment got a weaker policy, or a custom policy was relaxed.",
    group: "policy",
    severity: "medium",
    scoped: false,
    urgent: false,
  },
  "audit.chain_failed": {
    label: "Audit chain verification failed",
    description: "The tamper-evident audit log no longer verifies: rows were changed or removed.",
    group: "integrity",
    severity: "critical",
    scoped: false,
    urgent: true,
  },
  "environment.offline": {
    label: "Environment offline",
    description: "A Docker environment stopped answering (two checks in a row).",
    group: "operations",
    severity: "high",
    scoped: true,
    urgent: false,
  },
  "environment.online": {
    label: "Environment back online",
    description: "An environment that was reported offline answers again.",
    group: "operations",
    severity: "low",
    scoped: true,
    urgent: false,
  },
  "scanner.db_update_failed": {
    label: "Scanner DB update failing",
    description: "Trivy couldn't refresh its vulnerability database: new CVEs go unnoticed.",
    group: "operations",
    severity: "medium",
    scoped: false,
    urgent: false,
  },
  "security.admin_grant": {
    label: "New admin grant",
    description: "Someone was given the admin role (global or for one environment).",
    group: "access",
    severity: "high",
    scoped: false,
    urgent: true,
  },
  "security.2fa_reset": {
    label: "Two-factor reset",
    description: "An admin reset another user's two-factor authentication.",
    group: "access",
    severity: "high",
    scoped: false,
    urgent: true,
  },
  "security.user_disabled": {
    label: "User disabled",
    description: "An account was disabled and its sessions ended.",
    group: "access",
    severity: "medium",
    scoped: false,
    urgent: true,
  },
  "security.failed_logins": {
    label: "Repeated failed sign-ins or lockout",
    description: "Five failed sign-ins on one account within 15 minutes, a sign-in rate limit hit, or a two-factor lockout.",
    group: "access",
    severity: "high",
    scoped: false,
    urgent: true,
  },
  "agent.new_address": {
    label: "Agent connected from a new address",
    description: "An agent connected from an address it hasn't used before: expected if the host moved, otherwise its key may be in someone else's hands.",
    group: "access",
    severity: "high",
    scoped: true,
    urgent: true,
  },
  "notifications.channel_paused": {
    label: "Notification channel paused",
    description: "Another channel failed too often and was paused.",
    group: "operations",
    severity: "medium",
    scoped: false,
    urgent: false,
  },
};

export const SEVERITY_RANK: Record<FindingSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1 };

// ---------------------------------------------------------------- Channels

export const CHANNEL_TYPES = ["webhook", "slack", "discord", "ntfy", "gotify", "telegram", "email"] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];
export const channelTypeSchema = z.enum(CHANNEL_TYPES);

export const CHANNEL_TYPE_LABELS: Record<ChannelType, string> = {
  webhook: "Webhook",
  slack: "Slack",
  discord: "Discord",
  ntfy: "ntfy",
  gotify: "Gotify",
  telegram: "Telegram",
  email: "Email (SMTP)",
};

const noCredentials = (u: string) => {
  try {
    const url = new URL(u);
    return !url.username && !url.password;
  } catch {
    return false;
  }
};

const httpUrl = z
  .string()
  .trim()
  .max(2048)
  .url("Enter a full URL")
  .refine((u) => /^https?:\/\//i.test(u), "Use an http:// or https:// URL")
  .refine(noCredentials, "Remove the user name and password from the URL");

const httpsUrlOn = (hosts: RegExp, example: string) =>
  httpUrl.refine((u) => {
    const url = new URL(u);
    return url.protocol === "https:" && hosts.test(url.hostname) && !url.port;
  }, `Use the webhook URL it gave you (${example})`);

const slackUrl = httpsUrlOn(/^hooks\.slack\.com$/i, "https://hooks.slack.com/services/…").refine(
  (u) => new URL(u).pathname.startsWith("/services/") || new URL(u).pathname.startsWith("/triggers/"),
  "Use the webhook URL it gave you (https://hooks.slack.com/services/…)",
);
const discordUrl = httpsUrlOn(/^((ptb|canary)\.)?discord(app)?\.com$/i, "https://discord.com/api/webhooks/…").refine(
  (u) => /^\/api(\/v\d+)?\/webhooks\/\d+\/[\w-]+\/?$/.test(new URL(u).pathname),
  "Use the webhook URL it gave you (https://discord.com/api/webhooks/…)",
);

/** Secret fields per channel type: write-only, encrypted at rest. `required` ones must be set. */
export const CHANNEL_SECRETS = {
  webhook: { url: { label: "URL", required: true }, signingSecret: { label: "Signing secret", required: true } },
  slack: { webhookUrl: { label: "Webhook URL", required: true } },
  discord: { webhookUrl: { label: "Webhook URL", required: true } },
  ntfy: { topic: { label: "Topic", required: true }, token: { label: "Access token", required: false } },
  gotify: { token: { label: "App token", required: true } },
  telegram: { botToken: { label: "Bot token", required: true } },
  email: { password: { label: "Password", required: false } },
} as const satisfies Record<ChannelType, Record<string, { label: string; required: boolean }>>;

export type ChannelSecretField<T extends ChannelType = ChannelType> = keyof (typeof CHANNEL_SECRETS)[T] & string;

/** Value schema of each secret field (a write replaces it). */
export const CHANNEL_SECRET_SCHEMAS: { [T in ChannelType]: { [F in keyof (typeof CHANNEL_SECRETS)[T]]: z.ZodType<string> } } = {
  webhook: { url: httpUrl, signingSecret: z.string().trim().min(16, "Use at least 16 characters").max(256) },
  slack: { webhookUrl: slackUrl },
  discord: { webhookUrl: discordUrl },
  ntfy: {
    topic: z.string().trim().min(1, "Enter a topic").max(64).regex(/^[-_A-Za-z0-9]+$/, "Letters, digits, - and _ only"),
    token: z.string().trim().min(1).max(256),
  },
  gotify: { token: z.string().trim().min(1, "Enter the app token").max(256).regex(/^[\w.-]+$/, "That doesn't look like a Gotify app token") },
  telegram: { botToken: z.string().trim().regex(/^\d{3,20}:[\w-]{30,64}$/, "That doesn't look like a bot token (123456:ABC…)") },
  email: { password: z.string().min(1).max(512) },
};

export const SMTP_SECURITY = ["tls", "starttls", "none"] as const;
export type SmtpSecurity = (typeof SMTP_SECURITY)[number];

const hostnameRe = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i;
const smtpHost = z
  .string()
  .trim()
  .max(253)
  .refine((h) => hostnameRe.test(h) || z.ipv4().safeParse(h).success || z.ipv6().safeParse(h).success, "Enter a host name or IP address");

/** Non-secret settings per channel type (returned as-is). */
export const CHANNEL_CONFIG_SCHEMAS = {
  webhook: z.object({}).strict(),
  slack: z.object({}).strict(),
  discord: z.object({}).strict(),
  ntfy: z.object({ serverUrl: httpUrl.default("https://ntfy.sh") }).strict(),
  gotify: z.object({ serverUrl: httpUrl }).strict(),
  telegram: z
    .object({
      chatId: z
        .string()
        .trim()
        .regex(/^(-?\d{1,20}|@[A-Za-z][\w]{3,31})$/, "A numeric chat id (-100…) or @channelname"),
    })
    .strict(),
  email: z
    .object({
      host: smtpHost,
      port: z.coerce.number().int().min(1).max(65_535),
      security: z.enum(SMTP_SECURITY),
      username: z.string().trim().max(254).optional(),
      from: emailSchema,
      to: z.array(emailSchema).min(1, "Add a recipient").max(20),
    })
    .strict(),
} as const satisfies Record<ChannelType, z.ZodType>;

export type ChannelConfig<T extends ChannelType = ChannelType> = z.infer<(typeof CHANNEL_CONFIG_SCHEMAS)[T]>;

export const DIGEST_MAX_MINUTES = 24 * 60;

const routingFields = {
  name: z.string().trim().min(1, "Enter a name").max(80),
  enabled: z.boolean().default(true),
  events: z.array(notificationEventTypeSchema).max(NOTIFICATION_EVENT_TYPES.length).default([]),
  /** null: every environment. Only applies to events that belong to one. */
  environmentIds: z.array(z.string().min(1).max(64)).max(200).nullable().default(null),
  /** Quiet by default: only critical and high events until a channel asks for more. */
  minSeverity: z.enum(FINDING_SEVERITIES).default("high"),
  /** 0: send each event as it happens; else batch for this many minutes. */
  digestMinutes: z.number().int().min(0).max(DIGEST_MAX_MINUTES).default(0),
};

/** Secrets in a write: a string sets, null clears (optional fields), absent keeps. */
export const channelSecretsInputSchema = z.record(z.string().max(64), z.string().max(4096).nullable());

export const createChannelSchema = z.object({
  type: channelTypeSchema,
  ...routingFields,
  config: z.record(z.string(), z.unknown()).default({}),
  secrets: channelSecretsInputSchema.default({}),
});
export type CreateChannelInput = z.input<typeof createChannelSchema>;

export const updateChannelSchema = z
  .object({
    name: routingFields.name.optional(),
    enabled: z.boolean().optional(),
    events: z.array(notificationEventTypeSchema).max(NOTIFICATION_EVENT_TYPES.length).optional(),
    environmentIds: z.array(z.string().min(1).max(64)).max(200).nullable().optional(),
    minSeverity: z.enum(FINDING_SEVERITIES).optional(),
    digestMinutes: z.number().int().min(0).max(DIGEST_MAX_MINUTES).optional(),
    /** The whole config for the channel's type (replaces it). */
    config: z.record(z.string(), z.unknown()).optional(),
    secrets: channelSecretsInputSchema.optional(),
  })
  .strict();
export type UpdateChannelInput = z.infer<typeof updateChannelSchema>;

export const deleteChannelSchema = z.object({ confirmName: z.string().max(80) });

export interface ChannelSecretState {
  set: boolean;
  /** Last 4 characters, when set. */
  last4: string | null;
}

export const DELIVERY_STATUSES = ["collecting", "pending", "sending", "sent", "failed"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export interface NotificationChannelView {
  id: string;
  type: ChannelType;
  name: string;
  enabled: boolean;
  /** Where it sends, without secrets (e.g. "hooks.slack.com", "smtp.example.com:587"). */
  target: string;
  config: Record<string, unknown>;
  secrets: Record<string, ChannelSecretState>;
  events: NotificationEventType[];
  environmentIds: string[] | null;
  minSeverity: FindingSeverity;
  digestMinutes: number;
  paused: { at: string; reason: string } | null;
  consecutiveFailures: number;
  lastDelivery: { status: DeliveryStatus; at: string; test: boolean } | null;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationDeliveryView {
  id: string;
  status: DeliveryStatus;
  test: boolean;
  title: string;
  eventTypes: NotificationEventType[];
  eventCount: number;
  attempts: number;
  responseStatus: number | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  nextAttemptAt: string | null;
  finishedAt: string | null;
}

/** Created channels may come with a generated secret, shown this once. */
export interface CreatedChannel {
  channel: NotificationChannelView;
  revealed: Record<string, string>;
}

export interface TestResult {
  ok: boolean;
  delivery: NotificationDeliveryView;
}

// ---------------------------------------------------------------- Outbound (SSRF) settings

const ipv4 = z.ipv4();
const ipv6 = z.ipv6();
const cidr = z.union([z.cidrv4(), z.cidrv6()]);

/** A private host Rampart may send to: host name, IP or CIDR. Only private ranges can be opened. */
export const privateHostEntrySchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .refine(
    (v) => hostnameRe.test(v) || ipv4.safeParse(v).success || ipv6.safeParse(v).success || cidr.safeParse(v).success,
    "A host name, an IP address or a CIDR range (10.0.0.0/8)",
  );

export const MAX_PRIVATE_HOSTS = 50;

export const updateNotificationSettingsSchema = z
  .object({ privateHosts: z.array(privateHostEntrySchema).max(MAX_PRIVATE_HOSTS) })
  .strict();
export type UpdateNotificationSettingsInput = z.infer<typeof updateNotificationSettingsSchema>;

export interface NotificationSettingsView {
  privateHosts: string[];
  /** BETTER_AUTH_URL: messages link back to it. null: messages carry no links. */
  publicUrl: string | null;
  /** Always refused, whatever the allowlist says (Docker endpoints, Rampart's own addresses). */
  alwaysBlocked: string[];
  /** Channels paused after repeated failures (for the banner). */
  pausedChannels: number;
}

// ---------------------------------------------------------------- Messages

/** Values a message may carry: names, ids, counts. Never env values or compose content. */
export type NotificationValue = string | number | boolean | null | string[];

/** One event as webhooks receive it (schema rampart.notification/v1). */
export interface NotificationPayload {
  id: string;
  type: NotificationEventType | "notifications.test";
  severity: FindingSeverity;
  title: string;
  summary: string;
  /** Detail lines (at most 20), then `more` that weren't listed. */
  lines: string[];
  more: number;
  environment: { id: string; name: string } | null;
  /** Absolute link into Rampart; null when BETTER_AUTH_URL isn't set. */
  link: string | null;
  occurredAt: string;
  data: Record<string, NotificationValue>;
}

export const WEBHOOK_SCHEMA = "rampart.notification/v1";
export const SIGNATURE_HEADER = "X-Rampart-Signature";
