import { z } from "zod";
import { environmentNameSchema } from "./environments.ts";

/** What an agent's own allowlist enforces (packages/tunnel). Rampart only displays it. */
export const AGENT_MODES = ["full", "read-only"] as const;
export type AgentMode = (typeof AGENT_MODES)[number];

/**
 * How the agent trusts Rampart's TLS: `pin` (Rampart's own certificate, the
 * default, self-signed included) or `system` (Rampart behind a reverse proxy
 * with a publicly trusted certificate). Rampart's identity key is checked
 * in both cases.
 */
export const AGENT_TRUST_MODES = ["pin", "system"] as const;
export type AgentTrustMode = (typeof AGENT_TRUST_MODES)[number];

/** Enrollment tokens are single-use and expire after an hour. */
export const ENROLLMENT_TTL_MS = 60 * 60_000;

/** The address agents dial: https only, no credentials, no path beyond `/`. */
export const agentUrlSchema = z
  .string()
  .trim()
  .max(512)
  .transform((value, ctx) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "Enter Rampart's address, like https://rampart.example.com:9443" });
      return z.NEVER;
    }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
      ctx.addIssue({ code: "custom", message: "Use https://host[:port], with nothing after the port" });
      return z.NEVER;
    }
    return url.origin;
  });

export const enrollmentOptionsSchema = z.object({
  /** Where the agent reaches Rampart. Defaults to BETTER_AUTH_URL when that is set. */
  url: agentUrlSchema.optional(),
  trust: z.enum(AGENT_TRUST_MODES).default("pin"),
});
export type EnrollmentOptions = z.input<typeof enrollmentOptionsSchema>;

export const createAgentEnvironmentSchema = enrollmentOptionsSchema.extend({ name: environmentNameSchema });
export type CreateAgentEnvironmentInput = z.input<typeof createAgentEnvironmentSchema>;

export const revokeAgentSchema = z.object({ confirmName: z.string().max(64) });

/**
 * What an admin needs to start an agent: shown once, when issued. The token
 * is never stored in clear and never shown again.
 */
export interface AgentEnrollmentView {
  token: string;
  expiresAt: string;
  url: string;
  identityFingerprint: string;
  trust: { mode: "pin"; pins: string[] } | { mode: "system" };
}

/** An agent environment's agent, as Rampart knows it. Mode, version and hostname are the agent's own report. */
export interface AgentView {
  /** enrolled: a key is registered; pending: a token is out and no key yet (or revoked since). */
  state: "enrolled" | "pending" | "revoked";
  connected: boolean;
  mode: AgentMode | null;
  version: string | null;
  protocol: number | null;
  hostname: string | null;
  /** The address the agent's last connection came from (after trusted proxies). */
  remoteAddress: string | null;
  keyFingerprint: string | null;
  enrolledAt: string | null;
  lastConnectedAt: string | null;
  /** An unused enrollment token's expiry, if one is out. */
  enrollmentExpiresAt: string | null;
  /** The agent's protocol is one this Rampart can't speak (it was refused). */
  incompatible: boolean;
}
