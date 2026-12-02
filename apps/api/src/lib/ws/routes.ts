import { randomUUID } from "node:crypto";
import type { Db } from "@bulkhead/db";
import {
  type ExecQuery,
  execClientMessageSchema,
  execQuerySchema,
  type LogStreamQuery,
  logStreamQuerySchema,
  WS_CLOSE,
} from "@bulkhead/shared";
import type { createNodeWebSocket } from "@hono/node-ws";
import type { Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { auditRead } from "../../modules/audit/middleware.ts";
import { annotateAudit, writeAudit } from "../../modules/audit/service.ts";
import type { ContainerService, PreparedContainer } from "../../modules/containers/service.ts";
import { withTimeout } from "../../modules/environments/docker.ts";
import { DEFAULT_EXEC_TIMEOUTS, ExecSession, type ExecTimeouts } from "../../modules/exec/session.ts";
import { createLogParser } from "../../modules/logs/demux.ts";
import { LogSender } from "../../modules/logs/sender.ts";
import type { AppEnv } from "../context.ts";
import { errors } from "../errors.ts";
import { rateLimit } from "../rate-limit.ts";
import { requirePermission } from "../rbac.ts";
import { validate } from "../validate.ts";
import { requireTrustedOrigin, requireUpgrade, socketCap } from "./guards.ts";
import type { SocketRegistry } from "./registry.ts";

type UpgradeWebSocket = ReturnType<typeof createNodeWebSocket>["upgradeWebSocket"];

export interface SocketRouteDeps {
  db: Db;
  containers: ContainerService;
  sockets: SocketRegistry;
  upgradeWebSocket: UpgradeWebSocket;
  /** Origins allowed to open sockets (the public URL + trusted origins). */
  origins: string[];
  execTimeouts?: ExecTimeouts;
  connectRateLimit?: { max: number; windowMs: number; now?: () => number };
}

const ENV = { envParam: "envId" } as const;
const BASE = "/ws/environments/:envId/containers/:id";

/** Container looked up by preflight, per upgrade request. */
const preparedByRequest = new WeakMap<Request, PreparedContainer>();

function getPrepared(c: Context<AppEnv>): PreparedContainer {
  const prepared = preparedByRequest.get(c.req.raw);
  if (!prepared) throw new Error("preflight did not run");
  return prepared;
}

/** Look the container up before upgrading (404 is a plain HTTP refusal) and name it in the audit row. */
function preflight(containers: ContainerService, opts: { refuseSelf?: boolean } = {}) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const envId = c.req.param("envId") ?? "";
    const prepared = await containers.prepare(envId, c.req.param("id") ?? "");
    annotateAudit(c, {
      targetType: "container",
      targetRef: prepared.id,
      envId,
      metadata: { name: prepared.name, image: prepared.image },
    });
    if (opts.refuseSelf && prepared.isSelf) {
      // It holds the Docker socket: a shell there is root on the host. No override.
      throw errors.forbidden("Opening a terminal in Bulkhead's own container is not allowed");
    }
    preparedByRequest.set(c.req.raw, prepared);
    await next();
  });
}

/** Registers the logs and exec WebSocket routes (outside the typed /api surface). */
export function mountSocketRoutes(app: Hono<AppEnv>, deps: SocketRouteDeps) {
  const { containers, sockets, upgradeWebSocket } = deps;
  const connectLimit = rateLimit(deps.connectRateLimit ?? { max: 30, windowMs: 60_000 });
  const timeouts = deps.execTimeouts ?? DEFAULT_EXEC_TIMEOUTS;

  // Order matters: audit first (so refusals are recorded), then origin, rate
  // limit, permission and caps, all before anything is upgraded.
  app.get(
    `${BASE}/logs`,
    requireUpgrade,
    auditRead("logs.opened"),
    requireTrustedOrigin(deps.origins),
    connectLimit,
    requirePermission("containers:logs", ENV),
    socketCap(sockets, "logs"),
    validate("query", logStreamQuerySchema),
    preflight(containers),
    (c, next) => {
      const query = logStreamQuerySchema.parse(c.req.query());
      annotateAudit(c, { metadata: { options: query } });
      return upgradeWebSocket(() => logsHandler(c as Context<AppEnv>, deps, query))(c as never, next);
    },
  );

  app.get(
    `${BASE}/exec`,
    requireUpgrade,
    auditAction("exec.started"),
    requireTrustedOrigin(deps.origins),
    connectLimit,
    requirePermission("containers:exec", ENV),
    socketCap(sockets, "exec"),
    validate("query", execQuerySchema),
    preflight(containers, { refuseSelf: true }),
    (c, next) => {
      const query = execQuerySchema.parse(c.req.query());
      const prepared = getPrepared(c as Context<AppEnv>);
      const state = (prepared.raw.State ?? {}) as { Running?: boolean; Status?: string };
      if (!(state.Running === true || state.Status === "running")) {
        throw errors.conflict("The container isn't running");
      }
      const session = randomUUID();
      annotateAudit(c, { metadata: { session, shell: query.shell, user: query.user ?? "(container default)" } });
      return upgradeWebSocket(() => execHandler(c as Context<AppEnv>, deps, query, session, timeouts))(c as never, next);
    },
  );
}

/** Opening an exec socket is recorded even though it's a GET. */
function auditAction(action: string) {
  return auditRead(action);
}

function logsHandler(c: Context<AppEnv>, deps: SocketRouteDeps, query: LogStreamQuery) {
  const prepared = getPrepared(c);
  const user = c.get("user");
  const session = c.get("session");
  let stream: NodeJS.ReadableStream | undefined;
  let sender: LogSender | undefined;
  let unregister = () => {};
  let closed = false;

  const tty = (prepared.raw.Config as { Tty?: boolean } | undefined)?.Tty === true;
  const since = query.since ? (/^\d+$/.test(query.since) ? Number(query.since) : Math.floor(Date.parse(query.since) / 1000)) : undefined;

  return {
    onOpen: (_event: Event, ws: { send(d: string): void; close(code?: number, reason?: string): void; raw?: unknown }) => {
      if (!user || !session) return ws.close(WS_CLOSE.sessionRevoked, "session_revoked");
      const raw = ws.raw as { bufferedAmount: number };
      sender = new LogSender({ send: (d) => ws.send(d), bufferedAmount: () => raw.bufferedAmount });
      const parser = createLogParser({ tty, timestamps: query.timestamps }, (line) => sender?.push(line));
      unregister = deps.sockets.add({
        id: randomUUID(),
        kind: "logs",
        userId: user.id,
        sessionId: session.id,
        envId: prepared.envId,
        permission: "containers:logs",
        close: (code, reason) => ws.close(code, reason),
      });

      void (async () => {
        try {
          const result = await withTimeout(
            prepared.container.logs({
              follow: query.follow,
              stdout: query.stdout,
              stderr: query.stderr,
              tail: query.tail,
              timestamps: query.timestamps,
              ...(since && Number.isFinite(since) ? { since } : {}),
            }),
          );
          if (closed) {
            if (!Buffer.isBuffer(result)) (result as unknown as { destroy?: () => void }).destroy?.();
            return;
          }
          if (Buffer.isBuffer(result)) {
            parser.push(result);
            parser.end();
            sender?.end();
            return;
          }
          stream = result;
          stream.on("data", (chunk: Buffer) => parser.push(chunk));
          stream.on("end", () => {
            parser.end();
            sender?.end();
          });
          stream.on("error", () => sender?.end());
        } catch {
          sender?.end();
        }
      })();
    },
    onClose: () => {
      closed = true;
      sender?.close();
      (stream as unknown as { destroy?: () => void } | undefined)?.destroy?.();
      unregister();
    },
  };
}

function execHandler(c: Context<AppEnv>, deps: SocketRouteDeps, query: ExecQuery, marker: string, timeouts: ExecTimeouts) {
  const prepared = getPrepared(c);
  const user = c.get("user");
  const authSession = c.get("session");
  const ip = c.get("clientIp");
  let exec: ExecSession | undefined;
  let unregister = () => {};

  const config = (prepared.raw.Config ?? {}) as { User?: string };
  const hostConfig = (prepared.raw.HostConfig ?? {}) as { Privileged?: boolean };

  return {
    onOpen: (_event: Event, ws: { send(d: string | ArrayBuffer | Uint8Array): void; close(code?: number, reason?: string): void }) => {
      if (!user || !authSession) return ws.close(WS_CLOSE.sessionRevoked, "session_revoked");
      exec = new ExecSession({
        container: prepared.container,
        shell: query.shell,
        user: query.user,
        marker,
        timeouts,
        socket: {
          sendBinary: (data) => ws.send(new Uint8Array(data)),
          sendJson: (m) => ws.send(JSON.stringify(m)),
          close: (code, reason) => ws.close(code, reason),
        },
        onEnded: (ended) => {
          unregister();
          // Never keystrokes or output: they contain secrets.
          writeAudit(deps.db, {
            action: "exec.ended",
            userId: user.id,
            targetType: "container",
            targetRef: prepared.id,
            envId: prepared.envId,
            ip,
            metadata: {
              session: marker,
              name: prepared.name,
              image: prepared.image,
              shell: query.shell,
              user: query.user ?? "(container default)",
              reason: ended.reason,
              exitCode: ended.exitCode,
              durationMs: ended.durationMs,
              cleaned: ended.cleaned,
              outcome: ended.reason === "start_failed" ? "failure" : "success",
            },
          });
        },
      });
      const session = exec;
      unregister = deps.sockets.add({
        id: marker,
        kind: "exec",
        userId: user.id,
        sessionId: authSession.id,
        envId: prepared.envId,
        permission: "containers:exec",
        close: (_code, reason) => void session.end(reason),
      });
      void session.start({
        cols: query.cols,
        rows: query.rows,
        privileged: hostConfig.Privileged === true,
        defaultUser: config.User ?? "",
      });
    },
    onMessage: (event: MessageEvent) => {
      if (!exec) return;
      if (typeof event.data !== "string") {
        exec.input(Buffer.from(event.data as ArrayBuffer));
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      const parsed = execClientMessageSchema.safeParse(message);
      if (parsed.success && parsed.data.type === "resize") void exec.resize(parsed.data.cols, parsed.data.rows);
    },
    onClose: () => {
      void exec?.end("client_closed");
    },
  };
}
