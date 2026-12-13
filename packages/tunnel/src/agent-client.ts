import { randomBytes } from "node:crypto";
import { once } from "node:events";
import https from "node:https";
import { isIP } from "node:net";
import tls, { type TLSSocket } from "node:tls";
import { WebSocket } from "ws";
import type { AgentMode } from "./allowlist.ts";
import { type AgentTunnel, type DockerTarget, type RelayLogEntry, serveAgentTunnel } from "./agent-side.ts";
import { fingerprint, signWith, spkiPin, transcripts, verifyPins, verifySignature } from "./identity.ts";
import { DEFAULT_LIMITS, type TunnelLimits } from "./limits.ts";
import {
  AGENT_CLOSE,
  AGENT_SOCKET_PATH,
  type AgentFacts,
  ENROLL_PATH,
  enrollResponseSchema,
  HANDSHAKE_TIMEOUT_MS,
  helloSchema,
  parseMessage,
  refusedSchema,
  TUNNEL_PROTOCOL,
  welcomeSchema,
} from "./protocol.ts";
import { webSocketDuplex } from "./wire.ts";

/**
 * How the agent trusts Rampart's TLS: the public keys it pinned (the
 * default: works with Rampart's self-signed certificate, trusts no CA), or
 * the system's CAs (Rampart behind a reverse proxy with a public
 * certificate). Either way Rampart must also prove its identity key.
 */
export type RampartTrust = { pins: string[] } | { system: true };

export interface AgentKey {
  privateKeyPem: string;
  publicKey: string;
}

export class AgentConnectError extends Error {
  readonly code: "pin_mismatch" | "tls" | "refused" | "identity" | "protocol" | "network" | "enrollment";
  /** The TLS key Rampart presented (pin_mismatch), to repin after checking it out of band. */
  readonly seenPin?: string;
  /** The close code Rampart refused with. */
  readonly closeCode?: number;
  constructor(code: AgentConnectError["code"], message: string, extra: { seenPin?: string; closeCode?: number } = {}) {
    super(message);
    this.name = "AgentConnectError";
    this.code = code;
    if (extra.seenPin) this.seenPin = extra.seenPin;
    if (extra.closeCode !== undefined) this.closeCode = extra.closeCode;
  }
}

/** A TLS connection to Rampart, verified against the pins or the system CAs before anything is sent. */
export async function openRampartTls(url: URL, trust: RampartTrust, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<TLSSocket> {
  if (url.protocol !== "https:" && url.protocol !== "wss:") throw new AgentConnectError("tls", `Rampart's address must use https:// (got ${url.protocol})`);
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const port = Number(url.port || 443);
  const socket = tls.connect({
    host,
    port,
    ...(isIP(host) ? {} : { servername: host }),
    // With pins, the chain isn't checked against any CA: the key is (below).
    rejectUnauthorized: "system" in trust,
    ALPNProtocols: ["http/1.1"],
  });
  const timer = setTimeout(() => socket.destroy(new Error(`no TLS handshake within ${timeoutMs} ms`)), timeoutMs);
  try {
    await once(socket, "secureConnect");
  } catch (error) {
    socket.destroy();
    const e = error as NodeJS.ErrnoException;
    throw new AgentConnectError(
      "system" in trust && /certificate|self.signed|verify/i.test(e.message) ? "tls" : "network",
      `Can't reach Rampart at ${url.host}: ${e.code ?? e.message}`,
    );
  } finally {
    clearTimeout(timer);
  }
  if ("pins" in trust) {
    const cert = socket.getPeerX509Certificate();
    const seen = cert ? spkiPin(cert) : "none";
    if (!trust.pins.includes(seen)) {
      socket.destroy();
      throw new AgentConnectError("pin_mismatch", `Rampart's TLS key (${seen}) isn't one this agent pinned`, { seenPin: seen });
    }
  }
  return socket;
}

export interface EnrollOptions {
  url: string;
  trust: RampartTrust;
  token: string;
  /** From the command: the fingerprint of Rampart's identity key. */
  identityFingerprint: string;
  key: AgentKey;
  facts: AgentFacts;
}

export interface Enrollment {
  environmentId: string;
  environmentName: string;
  identityPublicKey: string;
  /** TLS pins Rampart signed, to save in place of the command's. */
  pins: string[] | null;
}

/** Spend an enrollment token: register this agent's key with Rampart and learn Rampart's identity key. */
export async function enrollAgent(opts: EnrollOptions): Promise<Enrollment> {
  const url = new URL(opts.url);
  const socket = await openRampartTls(url, opts.trust);
  const body = JSON.stringify({
    token: opts.token,
    publicKey: opts.key.publicKey,
    protocol: TUNNEL_PROTOCOL,
    agent: opts.facts,
    signature: signWith(opts.key.privateKeyPem, transcripts.enroll(opts.token, opts.key.publicKey)),
  });
  const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = https.request(
      {
        method: "POST",
        host: url.hostname,
        port: Number(url.port || 443),
        path: ENROLL_PATH,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
        // The socket whose key was just checked. No `agent`: with one, Node
        // ignores createConnection and would open a new, unchecked connection.
        createConnection: () => socket,
        timeout: 30_000,
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (d: string) => {
          if (data.length < 64 * 1024) data += d;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: data }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("Rampart didn't answer within 30 s")));
    req.on("error", reject);
    req.end(body);
  }).catch((error: Error) => {
    throw new AgentConnectError("network", `Enrollment failed: ${error.message}`);
  });
  if (status !== 201) {
    let message = `HTTP ${status}`;
    try {
      message = String((JSON.parse(text) as { error?: { message?: unknown }; message?: unknown }).error?.message ?? message);
    } catch {
      // keep the status
    }
    throw new AgentConnectError("enrollment", `Rampart refused the enrollment: ${message}`);
  }
  const response = parseMessage(enrollResponseSchema, text);
  if (!response) throw new AgentConnectError("enrollment", "Rampart's enrollment answer wasn't understood");
  if (fingerprint(response.identity.publicKey) !== opts.identityFingerprint) {
    throw new AgentConnectError(
      "identity",
      `Rampart's identity is ${fingerprint(response.identity.publicKey)}, not ${opts.identityFingerprint} as the command says: not enrolling`,
    );
  }
  if (!verifySignature(response.identity.publicKey, transcripts.enrolled(response.environment.id, opts.key.publicKey), response.signature)) {
    throw new AgentConnectError("identity", "Rampart's enrollment answer isn't signed by its identity key: not enrolling");
  }
  return {
    environmentId: response.environment.id,
    environmentName: response.environment.name,
    identityPublicKey: response.identity.publicKey,
    pins: response.pins ? verifyPins(response.identity.publicKey, response.pins) : null,
  };
}

export interface ConnectOptions {
  url: string;
  trust: RampartTrust;
  key: AgentKey;
  environmentId: string;
  identityPublicKey: string;
  facts: AgentFacts;
  docker: DockerTarget;
  mode: AgentMode;
  limits?: Partial<TunnelLimits>;
  heartbeat?: { intervalMs?: number; timeoutMs?: number };
  log?: (entry: RelayLogEntry) => void;
  /** Verified pins from Rampart (on connect, and when its certificate changes): save them. */
  onPins?: (pins: string[]) => void | Promise<void>;
}

export interface AgentConnection {
  tunnel: AgentTunnel;
  /** Resolves when the connection ends, with the WebSocket close code (1006 when it just dropped). */
  closed: Promise<{ code: number; reason: string }>;
  close(): void;
}

/**
 * Connect to Rampart and serve Docker: TLS checked first, then Rampart's
 * challenge answered with the agent's key, and Rampart's answer checked
 * against the identity it enrolled with. Only then does Docker traffic flow.
 */
export async function connectAgent(opts: ConnectOptions): Promise<AgentConnection> {
  const url = new URL(opts.url);
  const socket = await openRampartTls(url, opts.trust);
  const wsUrl = new URL(AGENT_SOCKET_PATH, url);
  wsUrl.protocol = "wss:";
  const max = DEFAULT_LIMITS.maxMessageBytes;
  const ws = new WebSocket(wsUrl, {
    createConnection: () => socket,
    maxPayload: max,
    perMessageDeflate: false,
    handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once("close", (code: number, reason: Buffer) => resolve({ code, reason: reason.toString() }));
  });
  ws.on("error", () => {});

  const messages: string[] = [];
  let wake: (() => void) | null = null;
  const onMessage = (data: Buffer, isBinary: boolean) => {
    if (isBinary) return ws.close(AGENT_CLOSE.badHandshake, "binary frame during the handshake");
    messages.push(data.toString());
    wake?.();
  };
  ws.on("message", onMessage);
  const next = async (deadline: number): Promise<string> => {
    while (messages.length === 0) {
      if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        const { code, reason } = await closed;
        throw new AgentConnectError(code === AGENT_CLOSE.incompatible ? "protocol" : "refused", `Rampart closed the connection (${code}${reason ? `: ${reason}` : ""})`, {
          closeCode: code,
        });
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new AgentConnectError("protocol", "Rampart didn't finish the handshake in time");
      await Promise.race([new Promise<void>((r) => (wake = r)), new Promise((r) => setTimeout(r, Math.min(left, 250))), closed]);
      wake = null;
    }
    return messages.shift() ?? "";
  };

  const fail = (error: AgentConnectError, code: number): never => {
    ws.close(code, error.message.slice(0, 120));
    throw error;
  };

  try {
    await Promise.race([
      once(ws, "open"),
      closed.then(({ code, reason }) => {
        throw new AgentConnectError("refused", `Rampart refused the connection (${code}${reason ? `: ${reason}` : ""})`, { closeCode: code });
      }),
    ]);
  } catch (error) {
    ws.terminate();
    if (error instanceof AgentConnectError) throw error;
    throw new AgentConnectError("network", `Can't open the tunnel: ${(error as Error).message}`);
  }

  const deadline = Date.now() + HANDSHAKE_TIMEOUT_MS;
  const hello = parseMessage(helloSchema, await next(deadline));
  if (!hello) fail(new AgentConnectError("protocol", "Rampart's greeting wasn't understood"), AGENT_CLOSE.badHandshake);
  const agentNonce = randomBytes(32).toString("base64url");
  ws.send(
    JSON.stringify({
      type: "auth",
      protocol: TUNNEL_PROTOCOL,
      environmentId: opts.environmentId,
      nonce: agentNonce,
      agent: opts.facts,
      signature: signWith(opts.key.privateKeyPem, transcripts.agentAuth(opts.environmentId, hello?.nonce ?? "", agentNonce)),
    }),
  );
  const answer = await next(deadline);
  const refused = parseMessage(refusedSchema, answer);
  if (refused) {
    const { code } = await closed;
    throw new AgentConnectError(refused.code === AGENT_CLOSE.incompatible ? "protocol" : "refused", refused.message, { closeCode: code || refused.code });
  }
  const welcome = parseMessage(welcomeSchema, answer);
  if (!welcome) fail(new AgentConnectError("protocol", "Rampart's answer wasn't understood"), AGENT_CLOSE.badHandshake);
  if (!verifySignature(opts.identityPublicKey, transcripts.serverAuth(opts.environmentId, hello?.nonce ?? "", agentNonce), welcome?.signature)) {
    fail(
      new AgentConnectError("identity", "Rampart didn't prove the identity this agent enrolled with: re-enroll if Rampart's identity was rotated"),
      AGENT_CLOSE.identityChanged,
    );
  }
  if (welcome?.pins && opts.onPins) {
    const pins = verifyPins(opts.identityPublicKey, welcome.pins);
    if (pins) await opts.onPins(pins);
  }

  // From here the WebSocket carries HTTP/2 only: Rampart starts it on "ready".
  ws.off("message", onMessage);
  ws.send(JSON.stringify({ type: "ready" }));
  const tunnel = serveAgentTunnel(webSocketDuplex(ws, { maxMessageBytes: max }), {
    docker: opts.docker,
    mode: opts.mode,
    ...(opts.limits ? { limits: opts.limits } : {}),
    ...(opts.heartbeat ? { heartbeat: opts.heartbeat } : {}),
    ...(opts.log ? { log: opts.log } : {}),
    onPins: async (signed) => {
      const pins = verifyPins(opts.identityPublicKey, signed);
      if (!pins) return false;
      await opts.onPins?.(pins);
      return true;
    },
  });
  return {
    tunnel,
    closed,
    close: () => {
      ws.close(AGENT_CLOSE.goingAway, "agent stopping");
      tunnel.close("agent stopping");
    },
  };
}
