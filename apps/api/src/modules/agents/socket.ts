import { randomBytes } from "node:crypto";
import type { Db } from "@rampart/db";
import type { createNodeWebSocket } from "@hono/node-ws";
import {
  AGENT_CLOSE,
  AGENT_SOCKET_PATH,
  type AuthMessage,
  authSchema,
  DEFAULT_LIMITS,
  HANDSHAKE_TIMEOUT_MS,
  parseMessage,
  readySchema,
  TUNNEL_PROTOCOL,
  webSocketDuplex,
} from "@rampart/tunnel";
import type { Context, Hono } from "hono";
import type { RawData, WebSocket } from "ws";
import type { AppEnv } from "../../lib/context.ts";
import { rateLimit } from "../../lib/rate-limit.ts";
import { requireUpgrade } from "../../lib/ws/guards.ts";
import type { UnauthenticatedAuditLimiter } from "../audit/limiter.ts";
import { writeAudit } from "../audit/service.ts";
import type { AgentService } from "./service.ts";

type UpgradeWebSocket = ReturnType<typeof createNodeWebSocket>["upgradeWebSocket"];

export interface AgentSocketDeps {
  db: Db;
  agents: AgentService;
  upgradeWebSocket: UpgradeWebSocket;
  /** Shared with the audit middleware: one row per source per minute for anonymous failures. */
  auditLimiter: UnauthenticatedAuditLimiter;
  /** Connection attempts per source IP. Injected in tests. */
  connectLimit?: { max: number; windowMs: number; now?: () => number };
  now?: () => Date;
}

/**
 * Where agents connect (they dial out; Rampart never connects to them). No
 * session and no Origin: an agent proves itself by signing Rampart's
 * challenge with its enrolled key, and checks Rampart's answer against the
 * identity it enrolled with. Only after both, and the agent's "ready", does
 * the socket carry HTTP/2 (packages/tunnel).
 *
 * Failed handshakes are audited through the anonymous-failure limiter, so a
 * flood of bad attempts can't grow audit_log. Connections that succeed are
 * not audited: lastConnectedAt and the logs record them, and the health
 * monitor reports the environment online.
 */
export function mountAgentSocket(app: Hono<AppEnv>, deps: AgentSocketDeps): void {
  app.get(
    AGENT_SOCKET_PATH,
    requireUpgrade,
    rateLimit({ ...(deps.connectLimit ?? { max: 120, windowMs: 60_000 }), key: (c) => `agent:${c.get("clientIp") ?? "unknown"}` }),
    (c, next) => deps.upgradeWebSocket(() => agentHandler(c as Context<AppEnv>, deps))(c as never, next),
  );
}

function agentHandler(c: Context<AppEnv>, deps: AgentSocketDeps) {
  const ip = c.get("clientIp") ?? null;
  const serverNonce = randomBytes(32).toString("base64url");
  let timer: NodeJS.Timeout | undefined;

  const auditFailure = (reason: string, envId: string | undefined, auth: AuthMessage | null) => {
    const decision = deps.auditLimiter.check(ip);
    if (!decision.record) return;
    try {
      writeAudit(
        deps.db,
        {
          action: "agents.auth_failed",
          userId: null,
          targetType: envId ? "environment" : null,
          targetRef: envId ?? null,
          envId: envId ?? null,
          ip,
          metadata: {
            reason,
            ...(auth ? { protocol: auth.protocol, agentVersion: auth.agent.version, agentMode: auth.agent.mode } : {}),
            outcome: "failure",
            ...(decision.suppressed > 0 ? { suppressedSinceLastRow: decision.suppressed } : {}),
          },
        },
        deps.now?.(),
      );
    } catch (error) {
      console.error("[audit] FAILED to write the agents.auth_failed row", error);
    }
  };

  return {
    onOpen(_event: Event, ctx: { raw?: unknown }) {
      const ws = ctx.raw as WebSocket;
      let stage: "auth" | "ready" | "tunnel" = "auth";
      let authed: { auth: AuthMessage; envId: string; envName: string; keyFingerprint: string; identityFingerprint: string } | null = null;

      const refuse = (code: number, message: string) => {
        clearTimeout(timer);
        ws.off("message", onMessage);
        try {
          ws.send(JSON.stringify({ type: "refused", code, message }));
        } catch {
          // closing anyway
        }
        ws.close(code, message.slice(0, 120));
      };

      const onMessage = (data: RawData, isBinary: boolean) => {
        if (isBinary) {
          auditFailure("binary frame during the handshake", authed?.envId, authed?.auth ?? null);
          return refuse(AGENT_CLOSE.badHandshake, "Binary data before the handshake finished");
        }
        if (stage === "auth") {
          const auth = parseMessage(authSchema, data);
          if (!auth) {
            auditFailure("malformed handshake", undefined, null);
            return refuse(AGENT_CLOSE.badHandshake, "The agent's handshake wasn't understood");
          }
          const result = deps.agents.authenticate(auth, serverNonce);
          if (!result.ok) {
            auditFailure(result.reason, result.envId, auth);
            if (result.envId) console.warn(`[agents] refused an agent for environment ${result.envId} from ${ip ?? "an unknown address"}: ${result.reason}`);
            return refuse(result.code, result.message);
          }
          authed = {
            auth,
            envId: result.env.id,
            envName: result.env.name,
            keyFingerprint: result.keyFingerprint,
            identityFingerprint: result.identityFingerprint,
          };
          stage = "ready";
          ws.send(JSON.stringify({ type: "welcome", ...result.welcome }));
          return;
        }
        if (stage === "ready" && authed) {
          if (!parseMessage(readySchema, data)) {
            // The agent couldn't verify Rampart, or isn't speaking the protocol.
            auditFailure("no ready after welcome", authed.envId, authed.auth);
            return refuse(AGENT_CLOSE.badHandshake, "Expected the agent's ready");
          }
          // Synchronous from here until the tunnel listens: HTTP/2 frames follow "ready" at once.
          clearTimeout(timer);
          stage = "tunnel";
          ws.off("message", onMessage);
          const duplex = webSocketDuplex(ws, { maxMessageBytes: DEFAULT_LIMITS.maxMessageBytes });
          deps.agents.recordConnection(authed.envId, authed.auth.agent, authed.auth.protocol, ip);
          void deps.agents.tunnels
            .attach(authed.envId, authed.envName, ws, duplex, {
              remoteAddress: ip,
              keyFingerprint: authed.keyFingerprint,
              identityFingerprint: authed.identityFingerprint,
              containerId: authed.auth.agent.containerId ?? null,
              connectedAt: deps.now?.() ?? new Date(),
            })
            .catch((error: Error) => console.error(`[agents] can't attach the tunnel of ${JSON.stringify(authed?.envName)}: ${error.message}`));
        }
      };

      ws.on("message", onMessage);
      // @hono/node-ws adds its own message listener right after onOpen; it
      // would copy every HTTP/2 frame into a MessageEvent nobody reads.
      queueMicrotask(() => {
        for (const listener of ws.listeners("message")) {
          if (listener !== onMessage) ws.off("message", listener as (...args: unknown[]) => void);
        }
      });
      timer = setTimeout(() => {
        if (stage === "tunnel") return;
        auditFailure("handshake timeout", authed?.envId, authed?.auth ?? null);
        refuse(AGENT_CLOSE.badHandshake, "The handshake took too long");
      }, HANDSHAKE_TIMEOUT_MS);
      timer.unref();
      ws.send(JSON.stringify({ type: "hello", protocol: TUNNEL_PROTOCOL, nonce: serverNonce }));
    },
    onClose() {
      clearTimeout(timer);
    },
  };
}
