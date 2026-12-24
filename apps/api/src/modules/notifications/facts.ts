import {
  type FindingSeverity,
  NOTIFICATION_EVENTS,
  type NotificationEventType,
  type NotificationValue,
} from "@rampart/shared";

/** One new problem: a finding, or an image's with every service it was found on. */
export interface FindingProblem {
  id: string;
  ruleId: string;
  /** Who it's about: `shop/web`, or `nginx:1.27 (5 services)`. */
  subject: string;
  /** The other services' findings of the same problem. */
  others?: string[];
}

/**
 * What the rest of the API reports. Each fact names things (ids, names,
 * rule and CVE ids, counts) and never carries env values, compose content
 * or secret matches; describeFact() turns it into the message every channel
 * renders.
 */
export type NotificationFact =
  | { type: "finding.new"; envId: string; severity: "critical" | "high"; findings: FindingProblem[] }
  | { type: "cve.fixable_critical"; envId: string; imageId: string; imageRef: string | null; cves: { cveId: string; pkg: string; installed: string; fixed: string }[] }
  | { type: "image.secret"; envId: string; imageId: string; imageRef: string | null; secrets: { path: string; title: string; category: string }[] }
  | { type: "deploy.blocked"; envId: string; stackId: string; stackName: string; policy: string; blocking: string[]; actorId: string | null }
  | { type: "policy.break_glass"; envId: string; stackId: string; stackName: string; policy: string; blocking: string[]; reason: string; actorId: string | null }
  | {
      type: "policy.weakened";
      target:
        | { kind: "environment"; envId: string; from: string; to: string }
        | { kind: "stack"; envId: string; stackId: string; stackName: string; to: string; reference: string }
        | { kind: "policy"; policyId: string; policyName: string };
      weakened: string[];
      reason: string | null;
      actorId: string | null;
    }
  | { type: "audit.chain_failed"; rows: number; brokenAt: { id: string; seq: number | null; reason: string }; trigger: "scheduled" | "manual" }
  | { type: "environment.offline"; envId: string; error: string | null; since: Date }
  | { type: "environment.online"; envId: string; downSince: Date | null }
  | { type: "scanner.db_update_failed"; kind: "db" | "java"; error: string }
  | { type: "security.admin_grant"; userId: string; environmentId: string | null; actorId: string | null; via: "grant" | "invite" }
  | { type: "security.2fa_reset"; userId: string; actorId: string | null }
  | { type: "security.user_disabled"; userId: string; actorId: string | null }
  | { type: "security.failed_logins"; kind: "failures"; email: string; count: number; windowMinutes: number; ips: string[] }
  | { type: "security.failed_logins"; kind: "rate_limited"; ip: string | null; path: string }
  | { type: "security.failed_logins"; kind: "2fa_locked"; userId: string; until: Date }
  | { type: "agent.new_address"; envId: string; address: string; known: string[]; hostname: string | null; keyFingerprint: string | null }
  | { type: "notifications.channel_paused"; channelId: string; channelName: string; failures: number; lastError: string | null };

/** What describeFact needs to look up. */
export interface DescribeContext {
  envName: (id: string) => string | null;
  user: (id: string) => { name: string; email: string } | null;
}

export interface EventDraft {
  type: NotificationEventType;
  severity: FindingSeverity;
  environment: { id: string; name: string } | null;
  dedupeKey: string;
  /** Repeats of the key within this window are dropped per channel. */
  dedupeMs: number;
  title: string;
  summary: string;
  lines: string[];
  /** Path in the UI (joined to BETTER_AUTH_URL when it's set). */
  path: string;
  data: Record<string, NotificationValue>;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const MAX_LINES = 20;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const imageRoute = (imageId: string) => encodeURIComponent(imageId.replace(/^sha256:/, ""));
const short = (s: string, max = 200) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
/** Error text from other systems: no URL credentials, one line, bounded. */
export const cleanError = (s: string) => short(s.replace(/\/\/[^/@\s]*@/g, "//***@").replace(/\s+/g, " ").trim(), 300);

export function describeFact(fact: NotificationFact, ctx: DescribeContext): EventDraft {
  const info = NOTIFICATION_EVENTS[fact.type];
  const env = (id: string) => ({ id, name: ctx.envName(id) ?? "deleted environment" });
  const who = (id: string | null) => {
    if (!id) return "someone";
    const u = ctx.user(id);
    return u ? `${u.name} (${u.email})` : "a deleted user";
  };
  const base = { type: fact.type, severity: info.severity, dedupeMs: DAY } as const;

  switch (fact.type) {
    case "finding.new": {
      const e = env(fact.envId);
      const ids = fact.findings.flatMap((f) => [f.id, ...(f.others ?? [])]).sort();
      return {
        ...base,
        severity: fact.severity,
        environment: e,
        dedupeKey: `finding.new:${fact.envId}:${fact.severity}:${ids.join(",")}`,
        title: `${plural(fact.findings.length, `new ${fact.severity} finding`)} on ${e.name}`,
        summary: `Posture found ${plural(fact.findings.length, `new ${fact.severity} problem`)} on ${e.name}.`,
        lines: fact.findings.map((f) => `${f.ruleId} on ${f.subject}`),
        path: fact.findings.length === 1 && fact.findings[0] ? `/env/${fact.envId}/posture?finding=${fact.findings[0].id}` : `/env/${fact.envId}/posture?severity=${fact.severity}&status=open`,
        data: { count: fact.findings.length, rules: [...new Set(fact.findings.map((f) => f.ruleId))] },
      };
    }
    case "cve.fixable_critical": {
      const e = env(fact.envId);
      const image = fact.imageRef ?? fact.imageId.slice(0, 19);
      return {
        ...base,
        environment: e,
        dedupeKey: `cve:${fact.envId}:${fact.imageId}:${fact.cves.map((c) => `${c.cveId}/${c.pkg}`).sort().join(",")}`,
        title: `${plural(fact.cves.length, "new fixable critical CVE")} in ${image}`,
        summary: `A scan of ${image} on ${e.name} found ${plural(fact.cves.length, "critical vulnerability", "critical vulnerabilities")} with a fix available.`,
        lines: fact.cves.map((c) => `${c.cveId} in ${c.pkg} ${c.installed}, fixed in ${c.fixed}`),
        path: `/env/${fact.envId}/vulnerabilities/${imageRoute(fact.imageId)}`,
        data: { image, imageId: fact.imageId, count: fact.cves.length, cves: fact.cves.map((c) => c.cveId) },
      };
    }
    case "image.secret": {
      const e = env(fact.envId);
      const image = fact.imageRef ?? fact.imageId.slice(0, 19);
      return {
        ...base,
        environment: e,
        dedupeKey: `secret:${fact.envId}:${fact.imageId}`,
        title: `${plural(fact.secrets.length, "secret")} found in ${image}`,
        summary: `A scan of ${image} on ${e.name} found ${plural(fact.secrets.length, "secret")} in its layers. Rotate them and rebuild the image.`,
        lines: fact.secrets.map((s) => `${s.title} in ${s.path}`),
        path: `/env/${fact.envId}/vulnerabilities/${imageRoute(fact.imageId)}?tab=secrets`,
        data: { image, imageId: fact.imageId, count: fact.secrets.length },
      };
    }
    case "deploy.blocked": {
      const e = env(fact.envId);
      return {
        ...base,
        environment: e,
        dedupeKey: `deploy.blocked:${fact.stackId}:${[...fact.blocking].sort().join(",")}`,
        dedupeMs: HOUR,
        title: `Deploy of ${fact.stackName} blocked by ${fact.policy}`,
        summary: `${who(fact.actorId)} tried to deploy ${fact.stackName} on ${e.name}; policy ${fact.policy} blocked it (${plural(fact.blocking.length, "blocking item")}).`,
        lines: fact.blocking,
        path: `/env/${fact.envId}/stacks/${fact.stackId}`,
        data: { stack: fact.stackName, policy: fact.policy, blocking: fact.blocking },
      };
    }
    case "policy.break_glass": {
      const e = env(fact.envId);
      return {
        ...base,
        environment: e,
        dedupeKey: `break_glass:${fact.stackId}:${fact.reason}:${[...fact.blocking].sort().join(",")}`,
        dedupeMs: HOUR,
        title: `Break-glass deploy of ${fact.stackName} past ${fact.policy}`,
        summary: `${who(fact.actorId)} deployed ${fact.stackName} on ${e.name} past policy ${fact.policy}. Reason: ${short(fact.reason)}`,
        lines: fact.blocking,
        path: `/env/${fact.envId}/stacks/${fact.stackId}`,
        data: { stack: fact.stackName, policy: fact.policy, blocking: fact.blocking, reason: short(fact.reason, 500) },
      };
    }
    case "policy.weakened": {
      const t = fact.target;
      const reason = fact.reason ? ` Reason: ${short(fact.reason)}` : "";
      if (t.kind === "environment") {
        const e = env(t.envId);
        return {
          ...base,
          environment: e,
          dedupeKey: `weakened:env:${t.envId}:${t.to}`,
          dedupeMs: HOUR,
          title: `${e.name} now uses a weaker policy (${t.to})`,
          summary: `${who(fact.actorId)} changed ${e.name}'s policy from ${t.from} to ${t.to}, which is weaker.${reason}`,
          lines: fact.weakened,
          path: `/settings/policies`,
          data: { from: t.from, to: t.to, weakened: fact.weakened },
        };
      }
      if (t.kind === "stack") {
        const e = env(t.envId);
        return {
          ...base,
          environment: e,
          dedupeKey: `weakened:stack:${t.stackId}:${t.to}`,
          dedupeMs: HOUR,
          title: `Stack ${t.stackName} now uses a weaker policy (${t.to})`,
          summary: `${who(fact.actorId)} gave ${t.stackName} on ${e.name} policy ${t.to}, weaker than the environment's ${t.reference}.${reason}`,
          lines: fact.weakened,
          path: `/env/${t.envId}/stacks/${t.stackId}`,
          data: { stack: t.stackName, to: t.to, reference: t.reference, weakened: fact.weakened },
        };
      }
      return {
        ...base,
        environment: null,
        dedupeKey: `weakened:policy:${t.policyId}:${fact.weakened.join(",")}`,
        dedupeMs: HOUR,
        title: `Policy ${t.policyName} was relaxed`,
        summary: `${who(fact.actorId)} edited policy ${t.policyName} and made it weaker.`,
        lines: fact.weakened,
        path: `/settings/policies`,
        data: { policy: t.policyName, weakened: fact.weakened },
      };
    }
    case "audit.chain_failed":
      return {
        ...base,
        environment: null,
        dedupeKey: `audit.chain:${fact.brokenAt.id}:${fact.brokenAt.reason}`,
        title: "Audit log verification failed",
        summary: `The audit chain breaks at entry ${fact.brokenAt.seq ?? "?"} (${fact.brokenAt.reason.replace(/_/g, " ")}) after ${plural(fact.rows, "verified entry", "verified entries")}: audit rows were changed or removed outside Rampart.`,
        lines: [],
        path: `/audit`,
        data: { rows: fact.rows, brokenAtSeq: fact.brokenAt.seq, brokenAtId: fact.brokenAt.id, reason: fact.brokenAt.reason, trigger: fact.trigger },
      };
    case "environment.offline": {
      const e = env(fact.envId);
      return {
        ...base,
        environment: e,
        dedupeKey: `env.offline:${fact.envId}`,
        dedupeMs: HOUR,
        title: `${e.name} is offline`,
        summary: `Rampart can't reach the Docker engine of ${e.name}${fact.error ? ` (${fact.error})` : ""}.`,
        lines: [],
        path: `/env/${fact.envId}`,
        data: { error: fact.error, since: fact.since.toISOString() },
      };
    }
    case "environment.online": {
      const e = env(fact.envId);
      return {
        ...base,
        environment: e,
        dedupeKey: `env.online:${fact.envId}`,
        dedupeMs: HOUR,
        title: `${e.name} is back online`,
        summary: `The Docker engine of ${e.name} answers again.`,
        lines: [],
        path: `/env/${fact.envId}`,
        data: { downSince: fact.downSince?.toISOString() ?? null },
      };
    }
    case "scanner.db_update_failed": {
      const which = fact.kind === "db" ? "vulnerability" : "Java";
      return {
        ...base,
        environment: null,
        dedupeKey: `scanner.db:${fact.kind}`,
        title: `Trivy ${which} DB update failing`,
        summary: `The ${which} database couldn't be refreshed: ${cleanError(fact.error)}. Scans keep using the old database and miss new CVEs.`,
        lines: [],
        path: `/settings/scanner`,
        data: { database: fact.kind },
      };
    }
    case "security.admin_grant": {
      const u = ctx.user(fact.userId);
      const scope = fact.environmentId ? `for ${ctx.envName(fact.environmentId) ?? "an environment"}` : "on every environment";
      return {
        ...base,
        environment: null,
        dedupeKey: `admin_grant:${fact.userId}:${fact.environmentId ?? "*"}`,
        dedupeMs: HOUR,
        title: `${u?.name ?? "A user"} is now an admin ${scope}`,
        summary: `${who(fact.actorId)} ${fact.via === "invite" ? "invited" : "gave"} ${u ? `${u.name} (${u.email})` : "a user"} ${fact.via === "invite" ? "as admin" : "the admin role"} ${scope}.`,
        lines: [],
        path: `/settings/users/${fact.userId}`,
        data: { user: u?.email ?? null, environmentId: fact.environmentId, via: fact.via },
      };
    }
    case "security.2fa_reset": {
      const u = ctx.user(fact.userId);
      return {
        ...base,
        environment: null,
        dedupeKey: `2fa_reset:${fact.userId}`,
        dedupeMs: HOUR,
        title: `Two-factor reset for ${u?.name ?? "a user"}`,
        summary: `${who(fact.actorId)} reset two-factor authentication for ${u ? `${u.name} (${u.email})` : "a user"} and ended their sessions.`,
        lines: [],
        path: `/settings/users/${fact.userId}`,
        data: { user: u?.email ?? null },
      };
    }
    case "agent.new_address": {
      const e = env(fact.envId);
      return {
        ...base,
        environment: e,
        dedupeKey: `agent.new_address:${fact.envId}:${fact.address}`,
        title: `The agent of ${e.name} connected from a new address`,
        summary: `The agent of ${e.name}${fact.hostname ? ` (${short(fact.hostname, 80)})` : ""} connected from ${fact.address}, which it hasn't used before. Expected if the host moved or changed networks; otherwise revoke the agent in Rampart.`,
        lines: fact.known.length ? [`Known addresses: ${fact.known.slice(0, MAX_LINES).join(", ")}`] : [],
        path: `/env/${fact.envId}`,
        data: { address: fact.address, known: fact.known, keyFingerprint: fact.keyFingerprint },
      };
    }
    case "security.user_disabled": {
      const u = ctx.user(fact.userId);
      return {
        ...base,
        environment: null,
        dedupeKey: `user_disabled:${fact.userId}`,
        dedupeMs: HOUR,
        title: `${u?.name ?? "A user"} was disabled`,
        summary: `${who(fact.actorId)} disabled ${u ? `${u.name} (${u.email})` : "a user"}.`,
        lines: [],
        path: `/settings/users/${fact.userId}`,
        data: { user: u?.email ?? null },
      };
    }
    case "security.failed_logins": {
      if (fact.kind === "failures") {
        return {
          ...base,
          environment: null,
          dedupeKey: `failed_logins:${fact.email}`,
          dedupeMs: HOUR,
          title: `${fact.count} failed sign-ins for ${fact.email}`,
          summary: `${plural(fact.count, "failed sign-in")} for ${fact.email} in ${fact.windowMinutes} minutes, from ${plural(fact.ips.length, "address", "addresses")}.`,
          lines: fact.ips.map((ip) => `from ${ip}`),
          path: `/audit?action=auth.login`,
          data: { email: fact.email, count: fact.count, ips: fact.ips },
        };
      }
      if (fact.kind === "rate_limited") {
        return {
          ...base,
          environment: null,
          dedupeKey: `rate_limited:${fact.ip ?? "?"}`,
          dedupeMs: HOUR,
          title: `Sign-in rate limit hit${fact.ip ? ` from ${fact.ip}` : ""}`,
          summary: `Too many sign-in attempts${fact.ip ? ` from ${fact.ip}` : ""}: further attempts are refused for a minute.`,
          lines: [],
          path: `/audit?action=auth.`,
          data: { ip: fact.ip, path: fact.path },
        };
      }
      const u = ctx.user(fact.userId);
      return {
        ...base,
        environment: null,
        dedupeKey: `2fa_locked:${fact.userId}:${fact.until.getTime()}`,
        title: `Two-factor locked for ${u?.email ?? "an account"}`,
        summary: `Five wrong two-factor codes in a row: ${u ? `${u.name} (${u.email})` : "the account"} can't verify until ${fact.until.toISOString().slice(11, 16)} UTC.`,
        lines: [],
        path: `/settings/users/${fact.userId}`,
        data: { user: u?.email ?? null, until: fact.until.toISOString() },
      };
    }
    case "notifications.channel_paused":
      return {
        ...base,
        environment: null,
        dedupeKey: `channel_paused:${fact.channelId}`,
        dedupeMs: HOUR,
        title: `Notification channel ${fact.channelName} paused`,
        summary: `${fact.channelName} failed ${plural(fact.failures, "delivery", "deliveries")} in a row and was paused. Fix it and resume it in Settings → Notifications.${fact.lastError ? ` Last error: ${cleanError(fact.lastError)}` : ""}`,
        lines: [],
        path: `/settings/notifications/${fact.channelId}`,
        data: { channel: fact.channelName, failures: fact.failures },
      };
  }
}
