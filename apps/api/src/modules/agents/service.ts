import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { and, type Db, type EnvironmentRow, eq, gt, isNotNull, isNull, schema, type SeenAddress } from "@rampart/db";
import { DEFAULT_POLICY_ID } from "@rampart/policy";
import {
  type AgentEnrollmentView,
  type AgentMode,
  type AgentSetupView,
  type AgentTrustMode,
  type AgentView,
  ENROLLMENT_TTL_MS,
} from "@rampart/shared";
import {
  AGENT_CLOSE,
  type AgentFacts,
  type AuthMessage,
  type EnrollRequest,
  type EnrollResponse,
  fingerprint,
  hashTokenSecret,
  parseEnrollmentToken,
  protocolSupported,
  type SignedPins,
  TOKEN_PREFIX,
  TUNNEL_PROTOCOL,
  MIN_SUPPORTED_PROTOCOL,
  transcripts,
  verifySignature,
} from "@rampart/tunnel";
import { errors } from "../../lib/errors.ts";
import { limiterKey } from "../audit/limiter.ts";
import { writeAuditInTransaction } from "../audit/service.ts";
import type { NotificationFact } from "../notifications/facts.ts";
import type { RampartIdentity } from "./identity.ts";
import type { TunnelInfo, TunnelRegistry } from "./tunnels.ts";

/** Every token failure gets the same answer: which check failed is not the caller's business. */
const BAD_TOKEN = "This enrollment token isn't valid: it may be mistyped, used or expired. Create a new one in Rampart.";

/** Addresses remembered per agent (most recently used first). */
export const MAX_SEEN_ADDRESSES = 16;

/** What an agent's address is remembered as: the address itself, or its /64 for IPv6 (privacy addresses rotate inside it). */
export const addressKey = (ip: string | null): string => limiterKey(ip);

/** Compared against when no row matches, so a wrong id costs the same time as a wrong secret. */
const DUMMY_HASH = hashTokenSecret(randomBytes(32).toString("base64url"));

export function protocolRange(): string {
  const min = Math.max(MIN_SUPPORTED_PROTOCOL, TUNNEL_PROTOCOL - 1);
  return min === TUNNEL_PROTOCOL ? String(TUNNEL_PROTOCOL) : `${min}–${TUNNEL_PROTOCOL}`;
}

export type AuthResult =
  | {
      ok: true;
      env: EnvironmentRow;
      keyFingerprint: string;
      /** The identity that signed the welcome: the tunnel is closed if it rotates. */
      identityFingerprint: string;
      welcome: { signature: string; pins?: SignedPins };
    }
  | { ok: false; code: number; message: string; envId?: string; reason: string };

export interface AgentServiceDeps {
  db: Db;
  identity: RampartIdentity;
  tunnels: TunnelRegistry;
  /** The SPKI pins of the certificate Rampart serves now; null when it doesn't serve HTTPS itself. */
  tlsPins: () => string[] | null;
  /** Where agents reach Rampart when the admin doesn't say: BETTER_AUTH_URL, when set. */
  defaultUrl: string | null;
  now?: () => Date;
}

/**
 * Agent environments: one-time enrollment tokens, the agents' keys, and the
 * challenge each connection answers. An agent's key is its only credential;
 * Rampart's identity key (identity.ts) is what the agent checks in return.
 */
export class AgentService {
  readonly #db: Db;
  readonly #identity: RampartIdentity;
  readonly #tunnels: TunnelRegistry;
  readonly #tlsPins: () => string[] | null;
  readonly #defaultUrl: string | null;
  readonly #now: () => Date;
  /** Agents refused for their protocol, for the UI (live state, not stored). */
  readonly #incompatible = new Map<string, number>();
  /** Notifications (agent.new_address); wired by connectNotificationSources. */
  notify: ((fact: NotificationFact) => void) | null = null;

  /** A revoked agent never comes back for the scans waiting for it: the scanner drops them and says how many. */
  dropScans: (envId: string) => number = () => 0;

  constructor(deps: AgentServiceDeps) {
    this.#db = deps.db;
    this.#identity = deps.identity;
    this.#tunnels = deps.tunnels;
    this.#tlsPins = deps.tlsPins;
    this.#defaultUrl = deps.defaultUrl;
    this.#now = deps.now ?? (() => new Date());
  }

  get tunnels(): TunnelRegistry {
    return this.#tunnels;
  }

  requireAgentEnv(envId: string): EnvironmentRow {
    const env = this.#db.select().from(schema.environments).where(eq(schema.environments.id, envId)).get();
    if (!env) throw errors.notFound("Environment not found");
    if (env.type !== "agent") throw errors.badRequest("This environment doesn't use an agent");
    return env;
  }

  /** The admin's choices for an enrollment, checked before anything is written. */
  #enrollmentTarget(opts: { url?: string | undefined; trust?: AgentTrustMode | undefined }): { url: string; trust: AgentEnrollmentView["trust"] } {
    const url = opts.url ?? this.#defaultUrl;
    if (!url) throw errors.badRequest("Enter the address agents use to reach Rampart (https://host:port)");
    if ((opts.trust ?? "pin") === "system") return { url, trust: { mode: "system" } };
    const pins = this.#tlsPins();
    if (!pins) {
      throw errors.badRequest(
        "Rampart isn't serving HTTPS itself, so there's no certificate for agents to pin. If a reverse proxy with a publicly trusted certificate is in front, choose the system trust store.",
      );
    }
    return { url, trust: { mode: "pin", pins } };
  }

  /** A new agent environment and its first enrollment token. */
  create(input: { name: string; url?: string | undefined; trust?: AgentTrustMode | undefined }, userId: string | null) {
    const target = this.#enrollmentTarget(input);
    const now = this.#now();
    const id = randomUUID();
    const env: EnvironmentRow = {
      id,
      name: input.name,
      type: "agent",
      endpoint: this.#tunnels.endpointFor(id),
      status: "unknown",
      lastSeenAt: null,
      policyId: DEFAULT_POLICY_ID,
      createdAt: now,
      updatedAt: now,
    };
    const enrollment = this.#db.transaction(
      (tx) => {
        tx.insert(schema.environments).values(env).run();
        tx.insert(schema.agents).values({ environmentId: id }).run();
        return this.#issue(tx as unknown as Db, id, target, userId, now);
      },
      { behavior: "immediate" },
    );
    void this.#tunnels.ensure(id, env.name).catch((error: Error) => console.error(`[agents] can't open the local endpoint of ${JSON.stringify(env.name)}: ${error.message}`));
    return { env, enrollment };
  }

  /** A new token for an agent environment (first enrollment, or re-enrolling). Unused older ones stop working. */
  issueEnrollment(envId: string, opts: { url?: string | undefined; trust?: AgentTrustMode | undefined }, userId: string | null): AgentEnrollmentView {
    const env = this.requireAgentEnv(envId);
    const target = this.#enrollmentTarget(opts);
    return this.#db.transaction((tx) => this.#issue(tx as unknown as Db, env.id, target, userId, this.#now()), { behavior: "immediate" });
  }

  #issue(db: Db, envId: string, target: { url: string; trust: AgentEnrollmentView["trust"] }, userId: string | null, now: Date): AgentEnrollmentView {
    db.delete(schema.agentEnrollments)
      .where(and(eq(schema.agentEnrollments.environmentId, envId), isNull(schema.agentEnrollments.usedAt)))
      .run();
    const id = randomBytes(16).toString("base64url");
    const secret = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + ENROLLMENT_TTL_MS);
    db.insert(schema.agentEnrollments)
      .values({
        id,
        environmentId: envId,
        secretHash: hashTokenSecret(secret).toString("hex"),
        createdBy: userId,
        createdAt: now,
        expiresAt,
      })
      .run();
    return {
      token: `${TOKEN_PREFIX}${id}.${secret}`,
      expiresAt: expiresAt.toISOString(),
      url: target.url,
      identityFingerprint: this.#identity.current().fingerprint,
      trust: target.trust,
    };
  }

  /**
   * Spend a token: register the agent's key. The token is looked up by its
   * id, its secret compared in constant time against the stored hash, and
   * it is marked used in the same statement that checks it is still unused
   * and unexpired, so two agents racing with one token can't both win.
   */
  enroll(req: EnrollRequest, ip: string | null): { response: EnrollResponse; env: EnvironmentRow; keyFingerprint: string } {
    const parsed = parseEnrollmentToken(req.token);
    const row = parsed
      ? this.#db.select().from(schema.agentEnrollments).where(eq(schema.agentEnrollments.id, parsed.id)).get()
      : undefined;
    const presented = hashTokenSecret(parsed?.secret ?? "");
    const stored = row ? Buffer.from(row.secretHash, "hex") : DUMMY_HASH;
    const matches = stored.length === presented.length && timingSafeEqual(stored, presented);
    const now = this.#now();
    if (!parsed || !row || !matches || row.usedAt || row.expiresAt.getTime() <= now.getTime()) {
      throw errors.unauthorized(BAD_TOKEN);
    }
    if (!protocolSupported(req.protocol)) {
      throw errors.conflict(
        `This agent speaks tunnel protocol ${req.protocol}; this Rampart speaks ${protocolRange()}. Run the agent image with the same version as Rampart.`,
      );
    }
    // Proof the agent holds the key it registers, bound to this token.
    if (!verifySignature(req.publicKey, transcripts.enroll(req.token, req.publicKey), req.signature)) {
      throw errors.badRequest("The enrollment isn't signed by the agent's key");
    }

    const keyFingerprint = fingerprint(req.publicKey);
    const env = this.#db.transaction(
      (tx) => {
        const spent = tx
          .update(schema.agentEnrollments)
          .set({ usedAt: now, usedFromIp: ip })
          .where(
            and(
              eq(schema.agentEnrollments.id, row.id),
              isNull(schema.agentEnrollments.usedAt),
              gt(schema.agentEnrollments.expiresAt, now),
            ),
          )
          .run();
        if (spent.changes !== 1) throw errors.unauthorized(BAD_TOKEN);
        const env = tx.select().from(schema.environments).where(eq(schema.environments.id, row.environmentId)).get();
        if (!env || env.type !== "agent") throw errors.unauthorized(BAD_TOKEN);
        const values = {
          publicKey: req.publicKey,
          keyFingerprint,
          enrolledAt: now,
          revokedAt: null,
          // A new key starts a new history: its first connection is audited,
          // and the address the token was spent from is the one it knows.
          firstConnectedAt: null,
          seenAddresses: [{ key: addressKey(ip), firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString() }],
          ...this.#facts(req.agent, req.protocol, ip),
        };
        tx.insert(schema.agents)
          .values({ environmentId: env.id, ...values })
          .onConflictDoUpdate({ target: schema.agents.environmentId, set: values })
          .run();
        return env;
      },
      { behavior: "immediate" },
    );
    this.#incompatible.delete(env.id);
    // Re-enrolled: a tunnel still open with the previous key closes now.
    this.#tunnels.revalidate();

    const identity = this.#identity.current();
    const pins = this.signedPins();
    return {
      env,
      keyFingerprint,
      response: {
        environment: { id: env.id, name: env.name },
        identity: { publicKey: identity.publicKey },
        signature: identity.sign(transcripts.enrolled(env.id, req.publicKey)),
        ...(pins ? { pins } : {}),
      },
    };
  }

  /**
   * Check an agent's answer to Rampart's challenge. A revoked agent learns it
   * is revoked only once it has proven it holds the revoked key.
   */
  authenticate(auth: AuthMessage, serverNonce: string): AuthResult {
    const unauthorized = (reason: string, envId?: string): AuthResult => ({
      ok: false,
      code: AGENT_CLOSE.unauthorized,
      message: "This agent isn't enrolled with this Rampart: enroll it again with a new token.",
      reason,
      ...(envId ? { envId } : {}),
    });
    const env = this.#db.select().from(schema.environments).where(eq(schema.environments.id, auth.environmentId)).get();
    if (!env || env.type !== "agent") return unauthorized("unknown environment");
    const agent = this.#db.select().from(schema.agents).where(eq(schema.agents.environmentId, env.id)).get();
    if (!agent?.publicKey) return unauthorized("no agent key enrolled", env.id);
    if (!verifySignature(agent.publicKey, transcripts.agentAuth(env.id, serverNonce, auth.nonce), auth.signature)) {
      return unauthorized("bad signature", env.id);
    }
    if (agent.revokedAt) {
      return {
        ok: false,
        code: AGENT_CLOSE.revoked,
        message: "This agent was revoked in Rampart: enroll it again with a new token.",
        envId: env.id,
        reason: "revoked",
      };
    }
    if (!protocolSupported(auth.protocol)) {
      this.#incompatible.set(env.id, auth.protocol);
      return {
        ok: false,
        code: AGENT_CLOSE.incompatible,
        message: `This agent speaks tunnel protocol ${auth.protocol}; this Rampart speaks ${protocolRange()}. Run the agent image with the same version as Rampart.`,
        envId: env.id,
        reason: "incompatible protocol",
      };
    }
    this.#incompatible.delete(env.id);
    const identity = this.#identity.current();
    const pins = this.signedPins();
    return {
      ok: true,
      env,
      keyFingerprint: agent.keyFingerprint ?? fingerprint(agent.publicKey),
      identityFingerprint: identity.fingerprint,
      welcome: { signature: identity.sign(transcripts.serverAuth(env.id, serverNonce, auth.nonce)), ...(pins ? { pins } : {}) },
    };
  }

  /**
   * What the agent said about itself on this connection (display only), and
   * where it came from. Routine reconnects leave no audit row; the first
   * connection after an enrollment does, and so does a connection from an
   * address this agent hasn't used (IPv6 by /64), which is also notified
   * (agent.new_address): a copied key shows up from somewhere new.
   */
  recordConnection(envId: string, facts: AgentFacts, protocol: number, ip: string | null): { first: boolean; newAddress: boolean } {
    const now = this.#now();
    const key = addressKey(ip);
    const outcome = this.#db.transaction(
      (tx) => {
        const agent = tx.select().from(schema.agents).where(eq(schema.agents.environmentId, envId)).get();
        if (!agent) return null;
        const known = agent.seenAddresses ?? [];
        const previous = known.find((a) => a.key === key);
        const first = agent.firstConnectedAt === null;
        const newAddress = !previous;
        const seen: SeenAddress[] = [
          { key, firstSeenAt: previous?.firstSeenAt ?? now.toISOString(), lastSeenAt: now.toISOString() },
          ...known.filter((a) => a.key !== key),
        ].slice(0, MAX_SEEN_ADDRESSES);
        tx.update(schema.agents)
          .set({ ...this.#facts(facts, protocol, ip), lastConnectedAt: now, firstConnectedAt: agent.firstConnectedAt ?? now, seenAddresses: seen })
          .where(eq(schema.agents.environmentId, envId))
          .run();
        if (first || newAddress) {
          writeAuditInTransaction(
            tx,
            {
              action: "agents.connected",
              userId: null,
              targetType: "environment",
              targetRef: envId,
              envId,
              ip,
              metadata: {
                reasons: [...(first ? ["first_connection"] : []), ...(newAddress ? ["new_address"] : [])],
                address: key,
                knownAddresses: known.map((a) => a.key),
                keyFingerprint: agent.keyFingerprint,
                agentVersion: facts.version,
                agentMode: facts.mode,
                hostname: facts.hostname || null,
                outcome: "success",
              },
            },
            now,
          );
        }
        return { first, newAddress, known: known.map((a) => a.key), keyFingerprint: agent.keyFingerprint };
      },
      { behavior: "immediate" },
    );
    if (!outcome) return { first: false, newAddress: false };
    if (outcome.newAddress) {
      this.notify?.({
        type: "agent.new_address",
        envId,
        address: key,
        known: outcome.known,
        hostname: facts.hostname || null,
        keyFingerprint: outcome.keyFingerprint,
      });
    }
    return { first: outcome.first, newAddress: outcome.newAddress };
  }

  #facts(facts: AgentFacts, protocol: number, ip: string | null) {
    return { mode: facts.mode, version: facts.version, protocol, hostname: facts.hostname || null, remoteAddress: ip };
  }

  /** Is an open tunnel still allowed? (the registry asks every 30 s, and after an enrollment). */
  validate(envId: string, info: TunnelInfo): { code: number; reason: string } | null {
    const agent = this.#db.select().from(schema.agents).where(eq(schema.agents.environmentId, envId)).get();
    if (!agent?.publicKey || agent.revokedAt) return { code: AGENT_CLOSE.revoked, reason: "agent revoked" };
    if (agent.keyFingerprint !== info.keyFingerprint) return { code: AGENT_CLOSE.revoked, reason: "agent re-enrolled with a new key" };
    if (this.#identity.current().fingerprint !== info.identityFingerprint) {
      return { code: AGENT_CLOSE.identityChanged, reason: "Rampart's identity was rotated" };
    }
    return null;
  }

  /** Stop trusting the agent's key and close its tunnel. The environment stays; enroll again to reconnect. */
  revoke(envId: string, confirmName: string): { env: EnvironmentRow; keyFingerprint: string | null; scansDropped: number } {
    const env = this.requireAgentEnv(envId);
    if (confirmName !== env.name) throw errors.badRequest("Type the environment name exactly to confirm");
    const now = this.#now();
    const agent = this.#db.transaction(
      (tx) => {
        const agent = tx.select().from(schema.agents).where(eq(schema.agents.environmentId, env.id)).get();
        if (!agent?.publicKey || agent.revokedAt) throw errors.conflict("This environment has no enrolled agent to revoke");
        tx.update(schema.agents).set({ revokedAt: now }).where(eq(schema.agents.environmentId, env.id)).run();
        tx.delete(schema.agentEnrollments)
          .where(and(eq(schema.agentEnrollments.environmentId, env.id), isNull(schema.agentEnrollments.usedAt)))
          .run();
        return agent;
      },
      { behavior: "immediate" },
    );
    const scansDropped = this.dropScans(env.id);
    this.#tunnels.disconnect(env.id, AGENT_CLOSE.revoked, "agent revoked");
    return { env, keyFingerprint: agent.keyFingerprint, scansDropped };
  }

  /** The TLS keys agents may accept, signed by Rampart's identity; null when Rampart doesn't serve TLS itself. */
  signedPins(): SignedPins | null {
    const pins = this.#tlsPins();
    if (!pins?.length) return null;
    const issuedAt = this.#now().toISOString();
    return { pins, issuedAt, signature: this.#identity.current().sign(transcripts.pins(pins, issuedAt)) };
  }

  /** Rampart's certificate changed: tell the connected agents (others repin with `rampart-agent repin`). */
  async pushPins(): Promise<void> {
    const signed = this.signedPins();
    if (!signed) return;
    const { sent, failed } = await this.#tunnels.pushPins(signed);
    if (sent || failed) console.log(`[agents] sent the new TLS pin to ${sent} agent(s)${failed ? `; ${failed} didn't take it (they need \`rampart-agent repin\`)` : ""}`);
  }

  /** Defaults for adding an agent, and the pins an agent that missed a certificate change should take. */
  setup(): Omit<AgentSetupView, "version"> {
    const pins = this.#tlsPins();
    return { url: this.#defaultUrl, identityFingerprint: this.#identity.current().fingerprint, pins: pins?.length ? pins : null };
  }

  /** The environment's agent was revoked (not merely never enrolled, or away). */
  revoked(envId: string): boolean {
    const agent = this.#db.select({ revokedAt: schema.agents.revokedAt }).from(schema.agents).where(eq(schema.agents.environmentId, envId)).get();
    return Boolean(agent?.revokedAt);
  }

  /** The mode the enrolled agent last reported (null: none yet, or revoked). Display only. */
  reportedMode(envId: string): AgentMode | null {
    const agent = this.#db
      .select({ mode: schema.agents.mode, revokedAt: schema.agents.revokedAt })
      .from(schema.agents)
      .where(eq(schema.agents.environmentId, envId))
      .get();
    return agent && !agent.revokedAt ? agent.mode : null;
  }

  view(envId: string, opts: { canManage: boolean }): AgentView {
    const agent = this.#db.select().from(schema.agents).where(eq(schema.agents.environmentId, envId)).get();
    const now = this.#now();
    const pending = this.#db
      .select({ expiresAt: schema.agentEnrollments.expiresAt })
      .from(schema.agentEnrollments)
      .where(
        and(
          eq(schema.agentEnrollments.environmentId, envId),
          isNull(schema.agentEnrollments.usedAt),
          gt(schema.agentEnrollments.expiresAt, now),
        ),
      )
      .get();
    const enrolled = Boolean(agent?.publicKey && !agent.revokedAt);
    const live = this.#tunnels.connected(envId);
    return {
      state: enrolled ? "enrolled" : agent?.revokedAt && !pending ? "revoked" : "pending",
      connected: enrolled && live !== null,
      mode: agent?.mode ?? null,
      version: agent?.version ?? null,
      protocol: agent?.protocol ?? null,
      hostname: agent?.hostname ?? null,
      remoteAddress: opts.canManage ? (live?.remoteAddress ?? agent?.remoteAddress ?? null) : null,
      keyFingerprint: opts.canManage ? (agent?.keyFingerprint ?? null) : null,
      enrolledAt: agent?.enrolledAt?.toISOString() ?? null,
      lastConnectedAt: agent?.lastConnectedAt?.toISOString() ?? null,
      enrollmentExpiresAt: opts.canManage ? (pending?.expiresAt.toISOString() ?? null) : null,
      incompatible: this.#incompatible.has(envId),
    };
  }
}

/**
 * Rotation (cli/rotate-identity.ts): every agent key stops working and every
 * unused token goes, because each was issued under the old identity.
 */
export function revokeAllAgents(db: Db, now: Date): number {
  return db.transaction(
    (tx) => {
      tx.delete(schema.agentEnrollments).where(isNull(schema.agentEnrollments.usedAt)).run();
      return tx.update(schema.agents).set({ revokedAt: now }).where(and(isNull(schema.agents.revokedAt), isNotNull(schema.agents.publicKey))).run().changes;
    },
    { behavior: "immediate" },
  );
}

