import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import http2, { type ClientHttp2Session, type ClientHttp2Stream, type OutgoingHttpHeaders } from "node:http2";
import type { Socket } from "node:net";
import { dirname } from "node:path";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream";
import {
  BODY_LENGTH_HEADER,
  fromTunnelResponse,
  RAW_HEADER,
  serializeResponseHead,
  toTunnelRequest,
  isTunnelKind,
  TUNNEL_HEADER,
  type TunnelKind,
} from "./headers.ts";
import { startHeartbeat } from "./heartbeat.ts";
import { DEFAULT_LIMITS, type TunnelLimits } from "./limits.ts";

/** HTTP/2's own initial stream limit, assumed until the agent's settings arrive. */
const ASSUMED_REMOTE_STREAMS = 100;
/** Receive windows: large enough that an image export isn't held to 64 KiB per round trip. */
const STREAM_WINDOW = 1024 * 1024;
const SESSION_WINDOW = 16 * 1024 * 1024;

export interface TunnelClientOptions {
  limits?: Partial<TunnelLimits>;
  heartbeat?: { intervalMs?: number; timeoutMs?: number };
  onRtt?: (ms: number) => void;
}

export type TunnelRefusal = "offline" | "busy";

/**
 * Rampart's end of one agent connection: an HTTP/2 client over the
 * WebSocket. Counts its open streams and refuses past the cap instead of
 * letting HTTP/2 queue the request behind long-lived streams.
 */
export class TunnelClient {
  readonly #session: ClientHttp2Session;
  readonly #maxStreams: number;
  #remoteStreams = ASSUMED_REMOTE_STREAMS;
  #active = 0;
  #reason = "closed";
  #duplex: Duplex | undefined;
  readonly closed: Promise<string>;

  constructor(duplex: Duplex, opts: TunnelClientOptions = {}) {
    const limits: TunnelLimits = { ...DEFAULT_LIMITS, ...opts.limits };
    this.#maxStreams = limits.maxStreams;
    this.#session = http2.connect("http://rampart-agent", {
      createConnection: () => duplex,
      settings: { enablePush: false, initialWindowSize: STREAM_WINDOW, maxHeaderListSize: limits.maxHeaderListBytes },
      maxSessionMemory: 64,
    });
    const session = this.#session;
    session.on("error", () => {});
    session.on("remoteSettings", (settings) => {
      this.#remoteStreams = settings.maxConcurrentStreams ?? ASSUMED_REMOTE_STREAMS;
    });
    session.once("connect", () => session.setLocalWindowSize(SESSION_WINDOW));
    const stop = startHeartbeat(session, {
      ...opts.heartbeat,
      ...(opts.onRtt ? { onRtt: opts.onRtt } : {}),
      onDead: (why) => this.close(why),
    });
    // Closed when either the session or the WebSocket stream under it is.
    this.closed = new Promise((resolve) => {
      const done = () => {
        stop();
        if (!session.destroyed) session.destroy();
        duplex.destroy();
        resolve(this.#reason);
      };
      session.once("close", done);
      duplex.once("close", done);
    });
    this.#duplex = duplex;
  }

  get open(): boolean {
    return !this.#session.closed && !this.#session.destroyed;
  }

  get activeStreams(): number {
    return this.#active;
  }

  /** Streams that can be open at once: the lower of ours and the agent's. */
  get capacity(): number {
    return Math.min(this.#maxStreams, this.#remoteStreams);
  }

  request(headers: OutgoingHttpHeaders): { stream: ClientHttp2Stream } | { refused: TunnelRefusal } {
    if (!this.open) return { refused: "offline" };
    if (this.#active >= this.capacity) return { refused: "busy" };
    let stream: ClientHttp2Stream;
    try {
      stream = this.#session.request(headers, { endStream: false });
    } catch {
      return { refused: "offline" };
    }
    this.#active += 1;
    stream.once("close", () => {
      this.#active -= 1;
    });
    stream.on("error", () => {});
    return { stream };
  }

  /** A control request the agent answers itself (/_rampart/…). Resolves with its status, or null when it couldn't be sent. */
  async control(path: string, body: unknown, timeoutMs = 10_000): Promise<number | null> {
    const opened = this.request({ ":method": "POST", ":path": path, "content-type": "application/json" });
    if ("refused" in opened) return null;
    const { stream } = opened;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        stream.close(http2.constants.NGHTTP2_CANCEL);
        resolve(null);
      }, timeoutMs);
      stream.once("response", (headers) => {
        clearTimeout(timer);
        resolve(Number(headers[":status"]));
        stream.resume();
      });
      stream.once("close", () => {
        clearTimeout(timer);
        resolve(null);
      });
      stream.end(JSON.stringify(body));
    });
  }

  close(reason = "closed by Rampart"): void {
    this.#reason = reason;
    this.#session.destroy();
    this.#duplex?.destroy();
  }
}

export interface LocalEndpointOptions {
  /** Unix socket path; its folder is created with mode 700. */
  path: string;
  /** Names the environment in messages: `The agent for "edge-1" is not connected`. */
  label?: string;
  /** Local connections at once (dockerode, compose, the docker CLI). */
  maxConnections?: number;
}

/** sun_path is 108 bytes on Linux, 104 on macOS. */
export const MAX_SOCKET_PATH = 100;

const MESSAGES: Record<TunnelRefusal, (label: string) => string> = {
  offline: (label) => `The agent${label} is not connected`,
  busy: (label) => `Too many open requests to the agent${label}; try again shortly`,
};

/**
 * The Docker endpoint Rampart uses for an agent environment: a unix socket
 * (mode 600, never a network port) that speaks the Docker API and forwards
 * each request through the agent's current tunnel. dockerode, the docker
 * CLI and compose work against it unchanged. With no tunnel attached it
 * answers 503 (`x-rampart-tunnel: offline`).
 */
export class LocalEndpoint {
  readonly path: string;
  readonly #label: string;
  readonly #server: http.Server;
  readonly #sockets = new Set<Socket>();
  #tunnel: TunnelClient | null = null;

  constructor(opts: LocalEndpointOptions) {
    if (opts.path.length > MAX_SOCKET_PATH) {
      throw new Error(`The socket path is too long for a unix socket (${opts.path.length} > ${MAX_SOCKET_PATH}): ${opts.path}`);
    }
    this.path = opts.path;
    this.#label = opts.label ? ` for ${JSON.stringify(opts.label)}` : "";
    this.#server = http.createServer({
      // Local, trusted clients: a followed log or an export may run for hours.
      requestTimeout: 0,
      headersTimeout: 60_000,
      keepAliveTimeout: 5_000,
      maxHeaderSize: DEFAULT_LIMITS.maxHeaderListBytes,
    });
    this.#server.maxConnections = opts.maxConnections ?? 256;
    this.#server.on("connection", (socket: Socket) => {
      this.#sockets.add(socket);
      socket.once("close", () => this.#sockets.delete(socket));
    });
    this.#server.on("request", (req: IncomingMessage, res: ServerResponse) => this.#onRequest(req, res));
    this.#server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => this.#onUpgrade(req, socket, head));
  }

  get tunnel(): TunnelClient | null {
    return this.#tunnel;
  }

  /** Route requests through `tunnel` from now on; detaches by itself when it closes. */
  attach(tunnel: TunnelClient): void {
    this.#tunnel = tunnel;
    void tunnel.closed.then(() => this.detach(tunnel));
  }

  /** Stop routing through `tunnel` (or whatever is attached). Doesn't close it. */
  detach(tunnel?: TunnelClient): void {
    if (!tunnel || this.#tunnel === tunnel) this.#tunnel = null;
  }

  async listen(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    try {
      const stat = await lstat(this.path);
      if (!stat.isSocket()) throw new Error(`${this.path} exists and isn't a socket`);
      await unlink(this.path); // left over from a crash
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen({ path: this.path, readableAll: false, writableAll: false }, () => {
        this.#server.off("error", reject);
        resolve();
      });
    });
    await chmod(this.path, 0o600);
  }

  async close(): Promise<void> {
    this.#tunnel = null;
    const done = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    for (const socket of this.#sockets) socket.destroy();
    await done.catch(() => {});
    await unlink(this.path).catch(() => {});
  }

  #reply(res: ServerResponse, status: number, kind: TunnelKind, message: string): void {
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { "content-type": "application/json", [TUNNEL_HEADER]: kind });
    res.end(JSON.stringify({ message, tunnel: kind }));
  }

  #open(headers: OutgoingHttpHeaders): { stream: ClientHttp2Stream } | { refused: TunnelRefusal } {
    const tunnel = this.#tunnel;
    if (!tunnel?.open) return { refused: "offline" };
    return tunnel.request(headers);
  }

  #onRequest(req: IncomingMessage, res: ServerResponse): void {
    req.on("error", () => {});
    const opened = this.#open(toTunnelRequest(req, null));
    if ("refused" in opened) {
      req.resume();
      return this.#reply(res, 503, opened.refused, MESSAGES[opened.refused](this.#label));
    }
    const { stream } = opened;
    req.pipe(stream);
    stream.once("response", (headers) => {
      const { status, headers: out } = fromTunnelResponse(headers);
      res.writeHead(status, out);
      // Docker answers some requests with headers now and a body much later
      // (wait, events, a quiet followed log); clients wait for the headers
      // (`docker run` starts the container only once `wait` has answered).
      res.flushHeaders();
      pipeline(stream, res, () => {});
    });
    stream.once("error", () => {
      if (!res.headersSent) this.#reply(res, 502, "failed", `The tunnel to the agent${this.#label} failed`);
      else res.destroy();
    });
    stream.once("close", () => {
      if (!res.headersSent) this.#reply(res, 502, "failed", `The tunnel to the agent${this.#label} closed`);
    });
    // The client went away (a closed events stream, an aborted export): cancel the stream.
    res.once("close", () => {
      if (!stream.closed) stream.close(http2.constants.NGHTTP2_CANCEL);
    });
  }

  #onUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    socket.on("error", () => {});
    socket.pause();
    const refuseRaw = (status: number, kind: TunnelKind, message: string, extra: OutgoingHttpHeaders = {}) => {
      const body = Buffer.from(JSON.stringify({ message, tunnel: kind }));
      const headers = { "content-type": "application/json", [TUNNEL_HEADER]: kind, ...extra };
      socket.end(Buffer.concat([Buffer.from(serializeResponseHead(status, http.STATUS_CODES[status] ?? "Error", headers, body), "latin1"), body]));
    };
    // Node (26+) hands an upgrade request's body (exec start options) to
    // `req`, and only the bytes after it to `socket`. Read the body first:
    // HTTP/2 holds a stream to its content-length, and stdin follows the body
    // on the same stream, so the length travels as rampart-body-length.
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= DEFAULT_LIMITS.maxRequestBodyBytes) chunks.push(chunk);
    });
    req.once("end", () => {
      if (size > DEFAULT_LIMITS.maxRequestBodyBytes) return refuseRaw(413, "too_large", "Request body too large for the Rampart agent");
      const headers = toTunnelRequest(req, String(req.headers.upgrade ?? "tcp"));
      delete headers["content-length"];
      headers[BODY_LENGTH_HEADER] = String(size);
      const opened = this.#open(headers);
      if ("refused" in opened) return refuseRaw(503, opened.refused, MESSAGES[opened.refused](this.#label));
      this.#relayUpgrade(opened.stream, socket, Buffer.concat([...chunks, head]), refuseRaw);
    });
  }

  #relayUpgrade(
    stream: ClientHttp2Stream,
    socket: Socket,
    first: Buffer,
    refuseRaw: (status: number, kind: TunnelKind, message: string, extra?: OutgoingHttpHeaders) => void,
  ): void {
    // Docker's 101, then the container's output, arrive on the stream as raw
    // bytes; the request body and then stdin go the other way, in that order.
    if (first.length > 0) stream.write(first);
    socket.pipe(stream);
    stream.once("response", (headers) => {
      if (headers[RAW_HEADER] === "1") {
        stream.pipe(socket);
        return;
      }
      // The agent refused before Docker saw it: answer with its status and message.
      socket.unpipe(stream);
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.once("end", () => {
        const { status, headers: out } = fromTunnelResponse(headers);
        let message = "Refused by the Rampart agent";
        try {
          message = String((JSON.parse(Buffer.concat(chunks).toString()) as { message?: unknown }).message ?? message);
        } catch {
          // keep the generic message
        }
        const kind = out[TUNNEL_HEADER];
        refuseRaw(status, isTunnelKind(kind) ? kind : "refused", message);
      });
    });
    stream.once("close", () => {
      if (stream.rstCode && stream.rstCode !== http2.constants.NGHTTP2_NO_ERROR) socket.destroy();
      else if (!socket.destroyed) socket.end();
    });
    socket.once("close", () => {
      if (!stream.closed) stream.close(http2.constants.NGHTTP2_CANCEL);
    });
  }
}
