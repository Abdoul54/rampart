import http from "node:http";
import http2, { type Http2Session, type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";
import net from "node:net";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream";
import { type AgentMode, checkRequest } from "./allowlist.ts";
import {
  BODY_LENGTH_HEADER,
  isHeaderToken,
  isPlainTarget,
  RAW_HEADER,
  serializeRequestHead,
  toDockerHeaders,
  toTunnelResponse,
  TUNNEL_HEADER,
  UPGRADE_HEADER,
  type TunnelKind,
} from "./headers.ts";
import { startHeartbeat } from "./heartbeat.ts";
import { CONTROL_PINS, CONTROL_PREFIX } from "./protocol.ts";
import { DEFAULT_LIMITS, TokenBucket, type TunnelLimits } from "./limits.ts";

/** Where the agent's Docker is: its socket, or (tests) a TCP address. */
export type DockerTarget = { socketPath: string } | { host: string; port: number };

/**
 * One line of the agent's own audit trail, written for every request that
 * changes something or takes over a connection, and for every refusal.
 * Never carries bodies, query strings or headers (environment variables
 * travel in bodies; registry credentials in headers).
 */
export interface RelayLogEntry {
  /** HTTP/2 stream id: unique within one tunnel connection. */
  stream: number;
  method: string;
  /** Decoded path, no query string; null when the path itself was refused as malformed. */
  path: string | null;
  outcome: "relayed" | "refused" | "failed";
  /** Docker's status (101 for a takeover), or the agent's refusal status. */
  status: number | null;
  reason?: string;
  /** Until Docker answered (or the refusal). */
  ms: number;
}

export function formatRelayLog(e: RelayLogEntry): string {
  const path = e.path === null ? "(malformed path)" : JSON.stringify(e.path);
  const status = e.status === null ? "-" : String(e.status);
  const reason = e.reason ? ` reason=${JSON.stringify(e.reason)}` : "";
  return `${e.outcome} stream=${e.stream} ${e.method} ${path} status=${status} ms=${e.ms}${reason}`;
}

export interface AgentTunnelOptions {
  docker: DockerTarget;
  mode: AgentMode;
  /**
   * Rampart sent new TLS pins (POST /_rampart/pins). Return true once the
   * signature checked out and they are saved; false refuses them.
   */
  onPins?: (signed: unknown) => boolean | Promise<boolean>;
  limits?: Partial<TunnelLimits>;
  log?: (entry: RelayLogEntry) => void;
  heartbeat?: { intervalMs?: number; timeoutMs?: number };
  now?: () => number;
}

export interface AgentTunnel {
  /** Resolves with the reason once the tunnel is closed, for whatever cause. */
  readonly closed: Promise<string>;
  readonly activeStreams: number;
  close(reason?: string): void;
}

function json(stream: ServerHttp2Stream, status: number, kind: TunnelKind, message: string): void {
  if (stream.destroyed || stream.closed) return;
  if (stream.headersSent) {
    stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
    return;
  }
  stream.respond({ ":status": status, "content-type": "application/json", [TUNNEL_HEADER]: kind });
  stream.end(JSON.stringify({ message, tunnel: kind }));
}

function headerObject(pairs: [string, string][]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = { host: "docker" };
  for (const [name, value] of pairs) {
    const current = out[name];
    out[name] = current === undefined ? value : Array.isArray(current) ? [...current, value] : [current, value];
  }
  return out;
}

const STATUS_LINE = /^HTTP\/1\.[01] (\d{3})/;
const MAX_CONTROL_BODY = 16 * 1024;

/**
 * Serve Docker to Rampart over one tunnel connection (the agent is the
 * HTTP/2 server even though it dialled out). Every request is checked
 * against the allowlist for `mode`, the rate limit, the stream cap and the
 * body cap before Docker sees it.
 */
export function serveAgentTunnel(duplex: Duplex, opts: AgentTunnelOptions): AgentTunnel {
  const limits: TunnelLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const now = opts.now ?? (() => performance.now());
  const bucket = new TokenBucket({ ratePerSecond: limits.ratePerSecond, burst: limits.rateBurst });
  const log = opts.log ?? (() => {});
  let active = 0;
  let session: Http2Session | undefined;
  let reason = "closed";
  let resolveClosed!: (reason: string) => void;
  const closed = new Promise<string>((resolve) => {
    resolveClosed = resolve;
  });

  const server = http2.createServer({
    settings: {
      enablePush: false,
      maxConcurrentStreams: limits.maxStreams,
      maxHeaderListSize: limits.maxHeaderListBytes,
    },
    maxSessionMemory: 32,
  });

  const connectDocker = (): net.Socket =>
    "socketPath" in opts.docker ? net.createConnection({ path: opts.docker.socketPath }) : net.createConnection(opts.docker);

  /** Requests for the agent itself, never Docker: only POST /_rampart/pins today. */
  const control = (stream: ServerHttp2Stream, method: string, target: string) => {
    if (method !== "POST" || target !== CONTROL_PINS || !opts.onPins) {
      return json(stream, 404, "refused", "Unknown agent control request");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_CONTROL_BODY) chunks.push(c);
    });
    stream.once("end", () => {
      void (async () => {
        let accepted = false;
        try {
          accepted = size <= MAX_CONTROL_BODY && (await opts.onPins?.(JSON.parse(Buffer.concat(chunks).toString())) ?? false);
        } catch {
          accepted = false;
        }
        if (accepted) {
          if (!stream.destroyed && !stream.closed) {
            stream.respond({ ":status": 204 });
            stream.end();
          }
        } else {
          json(stream, 400, "refused", "Pins refused: not signed by the Rampart this agent enrolled with");
        }
      })();
    });
  };

  server.on("stream", (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
    const started = now();
    const elapsed = () => Math.round(now() - started);
    const method = String(headers[":method"] ?? "");
    const target = String(headers[":path"] ?? "");
    const upgradeValue = headers[UPGRADE_HEADER];
    const upgrade = typeof upgradeValue === "string" ? upgradeValue : null;
    stream.on("error", () => {});

    const refuse = (status: number, kind: TunnelKind, why: string, path: string | null, message: string) => {
      log({ stream: stream.id ?? 0, method, path, outcome: "refused", status, reason: why, ms: elapsed() });
      json(stream, status, kind, message);
    };

    if (target.startsWith(CONTROL_PREFIX)) return void control(stream, method, target);
    if (!isPlainTarget(target) || (upgrade !== null && !isHeaderToken(upgrade))) {
      return refuse(403, "refused", "malformed request", null, "Refused by the Rampart agent: malformed request");
    }
    const decision = checkRequest({ method, target, upgrade: upgrade !== null }, opts.mode);
    if (!decision.allowed) {
      if (decision.readOnly) {
        return refuse(403, "read_only", decision.reason, decision.path, "This agent is read-only: it refuses changes, exec and attach");
      }
      return refuse(403, "refused", decision.reason, decision.path, `Refused by the Rampart agent: ${decision.reason}`);
    }
    if (active >= limits.maxStreams) {
      return refuse(503, "busy", "too many open requests", decision.path, "The Rampart agent has too many open requests");
    }
    if (!bucket.take()) {
      return refuse(429, "rate", "rate limit", decision.path, "Too many requests to the Rampart agent: slow down");
    }
    const declared = Number((upgrade !== null ? headers[BODY_LENGTH_HEADER] : headers["content-length"]) ?? 0);
    if (!Number.isSafeInteger(declared) || declared < 0 || declared > limits.maxRequestBodyBytes) {
      return refuse(413, "too_large", "request body too large", decision.path, "Request body too large for the Rampart agent");
    }

    active += 1;
    stream.once("close", () => {
      active -= 1;
    });
    const record = (outcome: RelayLogEntry["outcome"], status: number | null, why?: string) => {
      if (decision.write || outcome !== "relayed") {
        log({ stream: stream.id ?? 0, method, path: decision.path, outcome, status, ...(why ? { reason: why } : {}), ms: elapsed() });
      }
    };
    const dockerHeaders = toDockerHeaders(headers);

    if (upgrade !== null) {
      // Exec and attach: Docker answers 101 and the connection becomes the
      // container's stdio. Relay raw bytes both ways; the request body
      // (exec start options) and then stdin arrive on the same stream, in order.
      const sock = connectDocker();
      sock.on("error", (error: NodeJS.ErrnoException) => {
        if (!stream.headersSent) {
          record("failed", 502, error.code ?? error.message);
          json(stream, 502, "unreachable", `The Rampart agent can't reach Docker (${error.code ?? error.message})`);
        } else {
          stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
        }
      });
      sock.once("connect", () => {
        if (stream.destroyed || stream.closed) return sock.destroy();
        stream.respond({ ":status": 200, [RAW_HEADER]: "1" });
        sock.write(serializeRequestHead(method, target, dockerHeaders, upgrade, declared));
        sock.once("data", (first: Buffer) => {
          const status = STATUS_LINE.exec(first.subarray(0, 16).toString("latin1"))?.[1];
          record("relayed", status ? Number(status) : null);
        });
        stream.pipe(sock);
        sock.pipe(stream);
      });
      stream.once("close", () => {
        if (stream.rstCode && stream.rstCode !== http2.constants.NGHTTP2_NO_ERROR) sock.destroy();
        else sock.end();
      });
      sock.once("close", () => {
        if (!stream.closed && !stream.destroyed) stream.end();
      });
      return;
    }

    const upstream = http.request({
      ...("socketPath" in opts.docker ? { socketPath: opts.docker.socketPath } : { host: opts.docker.host, port: opts.docker.port }),
      method,
      path: target,
      headers: headerObject(dockerHeaders),
      agent: false,
      setHost: false,
    });
    let bytes = 0;
    let capped = false;
    stream.on("data", (chunk: Buffer) => {
      if (capped) return; // drained and dropped: the refusal is already on its way
      bytes += chunk.length;
      if (bytes > limits.maxRequestBodyBytes) {
        capped = true;
        upstream.destroy();
        record("refused", 413, "request body too large");
        json(stream, 413, "too_large", "Request body too large for the Rampart agent");
        return;
      }
      if (!upstream.write(chunk)) {
        stream.pause();
        upstream.once("drain", () => stream.resume());
      }
    });
    stream.once("end", () => {
      if (!capped) upstream.end();
    });
    upstream.on("response", (res) => {
      if (stream.destroyed || stream.closed) return res.destroy();
      record("relayed", res.statusCode ?? null);
      try {
        stream.respond(toTunnelResponse(res.statusCode ?? 502, res.headers));
      } catch {
        res.destroy();
        stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
        return;
      }
      pipeline(res, stream, () => {});
    });
    upstream.on("error", (error: NodeJS.ErrnoException) => {
      if (stream.headersSent || stream.destroyed) return;
      record("failed", 502, error.code ?? error.message);
      json(stream, 502, "unreachable", `The Rampart agent can't reach Docker (${error.code ?? error.message})`);
    });
    // Rampart went away (a closed events stream, a cancelled export): stop Docker's side too.
    stream.once("close", () => upstream.destroy());
  });

  server.on("session", (s: Http2Session) => {
    session = s;
    s.on("error", () => {});
    const stop = startHeartbeat(s, {
      ...opts.heartbeat,
      onDead: (why) => {
        reason = why;
        duplex.destroy();
      },
    });
    s.once("close", () => {
      stop();
      duplex.destroy();
    });
  });
  // Closed when either the session or the WebSocket stream under it is.
  const done = () => {
    if (session && !session.destroyed) session.destroy();
    duplex.destroy();
    resolveClosed(reason);
  };
  duplex.once("close", done);
  server.emit("connection", duplex);

  return {
    closed,
    get activeStreams() {
      return active;
    },
    close(why = "closed by the agent") {
      reason = why;
      session?.destroy();
      duplex.destroy();
    },
  };
}
