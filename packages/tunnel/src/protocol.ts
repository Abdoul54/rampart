import { z } from "zod";
import { AGENT_MODES } from "./allowlist.ts";
import { isPublicKey } from "./identity.ts";

/**
 * The tunnel protocol between Rampart and its agents. Bumped only for an
 * incompatible change (app versions move independently). Rampart accepts
 * agents on PROTOCOL and PROTOCOL - 1, so an agent can lag one step.
 */
export const TUNNEL_PROTOCOL = 1;
export const MIN_SUPPORTED_PROTOCOL = 1;

export function protocolSupported(protocol: number): boolean {
  return Number.isInteger(protocol) && protocol >= Math.max(MIN_SUPPORTED_PROTOCOL, TUNNEL_PROTOCOL - 1) && protocol <= TUNNEL_PROTOCOL;
}

/** The agent's WebSocket path on Rampart's public listener, and its enrollment endpoint. */
export const AGENT_SOCKET_PATH = "/ws/agent";
export const ENROLL_PATH = "/api/agents/enroll";

/** Time an agent has to finish the handshake. */
export const HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * WebSocket close codes. The agent reconnects after any of them except
 * `revoked` and `identityChanged` (it needs a new enrollment) and
 * `incompatible` (it needs an upgrade): those it reports and waits on.
 */
export const AGENT_CLOSE = {
  goingAway: 1001,
  badHandshake: 4400,
  unauthorized: 4401,
  revoked: 4403,
  replaced: 4409,
  /** The agent couldn't verify Rampart: a different identity than it enrolled with. */
  identityChanged: 4412,
  incompatible: 4426,
  rateLimited: 4429,
} as const;

const nonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "a 32-byte base64url nonce");
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/, "a 64-byte base64url signature");

export const agentFactsSchema = z.object({
  /** The agent's own version (display only). */
  version: z.string().max(64),
  /** What the agent's allowlist enforces. Display only on Rampart's side. */
  mode: z.enum(AGENT_MODES),
  /** The host the agent runs on, as it says (display only). */
  hostname: z.string().max(253).default(""),
  /**
   * The container the agent runs in, when it runs in one: Rampart gives that
   * container (and no look-alike) the documented exception for its socket.
   */
  containerId: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type AgentFacts = z.infer<typeof agentFactsSchema>;

export const helloSchema = z.object({
  type: z.literal("hello"),
  protocol: z.number().int(),
  nonce,
});

export const authSchema = z.object({
  type: z.literal("auth"),
  protocol: z.number().int(),
  environmentId: z.string().min(1).max(64),
  nonce,
  agent: agentFactsSchema,
  signature,
});
export type AuthMessage = z.infer<typeof authSchema>;

export const signedPinsSchema = z.object({
  pins: z.array(z.string()).min(1).max(8),
  issuedAt: z.string().max(40),
  signature,
});

export const welcomeSchema = z.object({
  type: z.literal("welcome"),
  signature,
  /** The TLS keys the agent may accept, signed by Rampart's identity (absent behind a reverse proxy). */
  pins: signedPinsSchema.optional(),
});

/**
 * The agent checked the welcome (Rampart's signature, the pins): HTTP/2
 * starts after this, never before, so nothing binary reaches an agent that
 * is still deciding whether it trusts Rampart.
 */
export const readySchema = z.object({ type: z.literal("ready") });

export const refusedSchema = z.object({
  type: z.literal("refused"),
  code: z.number().int(),
  message: z.string().max(300),
});

export const enrollRequestSchema = z.object({
  token: z.string().max(128),
  publicKey: z.string().refine(isPublicKey, "an Ed25519 public key (32 bytes, base64url)"),
  protocol: z.number().int(),
  agent: agentFactsSchema,
  signature,
});
export type EnrollRequest = z.infer<typeof enrollRequestSchema>;

export const enrollResponseSchema = z.object({
  environment: z.object({ id: z.string(), name: z.string() }),
  identity: z.object({ publicKey: z.string() }),
  signature,
  pins: signedPinsSchema.optional(),
});
export type EnrollResponse = z.infer<typeof enrollResponseSchema>;

/** One JSON control message, parsed against a schema; null when it isn't one. */
export function parseMessage<T>(schema: z.ZodType<T>, data: unknown): T | null {
  try {
    const result = schema.safeParse(JSON.parse(String(data)));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** Control requests Rampart sends the agent over the tunnel; the agent answers them itself, never Docker. */
export const CONTROL_PREFIX = "/_rampart/";
export const CONTROL_PINS = "/_rampart/pins";
