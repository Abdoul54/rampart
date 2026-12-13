import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http, { type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Bytes served by GET /images/big/get: a repeating pattern, so corruption shows in the hash. */
export const BIG_IMAGE_BYTES = 32 * 1024 * 1024;

export function bigImageHash(): string {
  const hash = createHash("sha256");
  const chunk = patternChunk();
  for (let sent = 0; sent < BIG_IMAGE_BYTES; sent += chunk.length) hash.update(chunk);
  return hash.digest("hex");
}

function patternChunk(): Buffer {
  const chunk = Buffer.alloc(64 * 1024);
  for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 31 + 7) % 251;
  return chunk;
}

export interface SeenRequest {
  method: string;
  url: string;
  body: string;
  headers: IncomingMessage["headers"];
}

/**
 * Just enough of the Docker Engine API, on a unix socket, to check what the
 * tunnel relays: every request that reaches it is recorded in `seen`.
 */
export class FakeDocker {
  readonly seen: SeenRequest[] = [];
  /** Event streams that were opened, and whether their connection has closed since. */
  readonly eventStreams: { closed: boolean }[] = [];
  readonly #server: http.Server;
  readonly #sockets = new Set<Socket>();
  #dir = "";
  path = "";

  constructor() {
    this.#server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString();
        this.seen.push({ method: req.method ?? "", url: req.url ?? "", body, headers: req.headers });
        const path = (req.url ?? "").split("?")[0]?.replace(/^\/v[\d.]+/, "") ?? "";
        const sendJson = (status: number, value: unknown) => {
          res.writeHead(status, { "content-type": "application/json", "api-version": "1.47" });
          res.end(JSON.stringify(value));
        };
        if (path === "/_ping") {
          res.writeHead(200, { "content-type": "text/plain", "api-version": "1.47", ostype: "linux" });
          return res.end(req.method === "HEAD" ? undefined : "OK");
        }
        if (path === "/version") return sendJson(200, { Version: "29.0.0-fake", ApiVersion: "1.47" });
        if (path === "/containers/json") return sendJson(200, [{ Id: "abc", Names: ["/web"] }]);
        if (path === "/containers/create") return sendJson(201, { Id: "new", Warnings: [], bodyBytes: body.length });
        if (/^\/containers\/[^/]+\/(stop|start|restart|kill)$/.test(path)) {
          res.writeHead(204);
          return res.end();
        }
        if (/^\/containers\/[^/]+\/exec$/.test(path)) return sendJson(201, { Id: "exec1" });
        if (/^\/containers\/[^/]+\/wait$/.test(path)) {
          // Like Docker: headers at once, the body when the container exits.
          res.writeHead(200, { "content-type": "application/json" });
          res.flushHeaders();
          const timer = setTimeout(() => res.end(JSON.stringify({ StatusCode: 0 })), 2_000);
          res.on("close", () => clearTimeout(timer));
          return;
        }
        if (path === "/events") {
          const stream = { closed: false };
          this.eventStreams.push(stream);
          res.writeHead(200, { "content-type": "application/json" });
          res.flushHeaders();
          const timer = setInterval(() => res.write(`${JSON.stringify({ Type: "container", Action: "tick" })}\n`), 20);
          res.on("close", () => {
            stream.closed = true;
            clearInterval(timer);
          });
          return;
        }
        if (path === "/images/big/get") {
          res.writeHead(200, { "content-type": "application/x-tar" });
          const chunk = patternChunk();
          let sent = 0;
          const pump = () => {
            while (sent < BIG_IMAGE_BYTES) {
              sent += chunk.length;
              if (!res.write(chunk)) return void res.once("drain", pump);
            }
            res.end();
          };
          return pump();
        }
        sendJson(404, { message: `fake docker: no route for ${req.method} ${path}` });
      });
    });
    this.#server.on("connection", (socket: Socket) => {
      this.#sockets.add(socket);
      socket.once("close", () => this.#sockets.delete(socket));
    });
    // POST /exec/{id}/start with Upgrade: tcp. Reads the JSON body, answers 101,
    // then upper-cases stdin back; on half-close says "bye" and ends.
    // Node 26 delivers the request body on `req`, and what follows on `socket`.
    this.#server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
      const record = { method: req.method ?? "", url: req.url ?? "", body: "", headers: req.headers };
      this.seen.push(record);
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.once("end", () => {
        record.body = Buffer.concat(chunks).toString();
        socket.write(
          "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n",
        );
        if (head.length > 0) socket.write(head.toString().toUpperCase());
        socket.on("data", (data: Buffer) => socket.write(data.toString().toUpperCase()));
        socket.on("end", () => socket.end("bye\n"));
      });
    });
  }

  async start(): Promise<this> {
    this.#dir = await mkdtemp(join(tmpdir(), "rampart-fake-docker-"));
    this.path = join(this.#dir, "docker.sock");
    await new Promise<void>((resolve) => this.#server.listen(this.path, resolve));
    return this;
  }

  /** Requests whose path (after the version prefix) matches. */
  saw(pattern: RegExp): SeenRequest[] {
    return this.seen.filter((r) => pattern.test((r.url.split("?")[0] ?? "").replace(/^\/v[\d.]+/, "")));
  }

  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    await rm(this.#dir, { recursive: true, force: true });
  }
}
