import { randomUUID } from "node:crypto";
import type { Db } from "@rampart/db";
import {
  type ExecQuery,
  execClientMessageSchema,
  execQuerySchema,
  type LogStreamQuery,
  logStreamQuerySchema,
  type JobInfo,
  type JobMessage,
  type Permission,
  WS_CLOSE,
} from "@rampart/shared";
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
import type { ImageService } from "../../modules/images/service.ts";
import type { JobEvent, JobSubscription } from "../jobs.ts";
import type { StackService } from "../../modules/stacks/service.ts";
import type { AppEnv } from "../context.ts";
import { AppError, errors } from "../errors.ts";
import { rateLimit } from "../rate-limit.ts";
import { requirePermission } from "../rbac.ts";
import { validate } from "../validate.ts";
import type { OriginPolicy } from "../origin.ts";
import { requireTrustedOrigin, requireUpgrade, socketCap } from "./guards.ts";
import { SOCKET_CAPS, type SocketRegistry } from "./registry.ts";

type UpgradeWebSocket = ReturnType<typeof createNodeWebSocket>["upgradeWebSocket"];

export interface SocketRouteDeps {
  db: Db;
  containers: ContainerService;
  stacks: StackService;
  images: ImageService;
  sockets: SocketRegistry;
  upgradeWebSocket: UpgradeWebSocket;
  /** Origins allowed to open sockets (the pinned URL + trusted origins, or same-origin). */
  origins: OriginPolicy;
  execTimeouts?: ExecTimeouts;
  connectRateLimit?: { max: number; windowMs: number; now?: () => number };
}

/** New logs, terminal and job sockets per user. */
const CONNECT_LIMIT = { max: 30, windowMs: 60_000 };
/**
 * New presence sockets per user: every page load is one, in every tab, so they
 * have their own budget. Sharing the one above, a person clicking through pages
 * was refused and told Rampart was down, and couldn't open a log either.
 */
const PRESENCE_LIMIT = { max: 120, windowMs: 60_000 };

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
      throw errors.forbidden("Opening a terminal in Rampart's own container is not allowed");
    }
    preparedByRequest.set(c.req.raw, prepared);
    await next();
  });
}

/** Registers the logs and exec WebSocket routes (outside the typed /api surface). */
export function mountSocketRoutes(app: Hono<AppEnv>, deps: SocketRouteDeps) {
  const { containers, sockets, upgradeWebSocket } = deps;
  const connectLimit = rateLimit(deps.connectRateLimit ?? CONNECT_LIMIT);
  const presenceLimit = rateLimit(PRESENCE_LIMIT);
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
      containers.assertWritable(c.req.param("envId") ?? "");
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

  // Output of a stack's latest compose job (operator+: it can name images,
  // volumes and errors from the file). Reading it isn't audited; the job is.
  app.get(
    "/ws/environments/:envId/stacks/:stackId/output",
    requireUpgrade,
    requireTrustedOrigin(deps.origins),
    connectLimit,
    requirePermission("stacks:operate", ENV),
    socketCap(sockets, "jobs"),
    (c, next) => {
      const envId = c.req.param("envId") ?? "";
      const row = deps.stacks.require(envId, c.req.param("stackId") ?? "");
      if (!deps.stacks.jobs.latest(row.id)) throw errors.notFound("This stack has no operation to follow yet");
      const subscribe = (listener: (event: JobEvent) => void) => deps.stacks.jobs.subscribe(row.id, listener);
      return upgradeWebSocket(() => jobOutputHandler(c as Context<AppEnv>, deps, envId, "stacks:operate", subscribe))(c as never, next);
    },
  );

  // Presence (any signed-in user; see presenceHandler). The per-user cap
  // applies only with a session: without one the socket closes itself.
  app.get(
    "/ws/presence",
    requireUpgrade,
    requireTrustedOrigin(deps.origins),
    presenceLimit,
    createMiddleware<AppEnv>(async (c, next) => {
      const user = c.get("user");
      if (user && sockets.count(user.id, "presence") >= SOCKET_CAPS.presence) {
        throw new AppError(429, "rate_limited", `Too many open tabs (max ${SOCKET_CAPS.presence})`);
      }
      await next();
    }),
    (c, next) => upgradeWebSocket(() => presenceHandler(c as Context<AppEnv>, deps))(c as never, next),
  );

  // Output of an image pull (same audience as starting one). Only jobs of this environment.
  app.get(
    "/ws/environments/:envId/images/pulls/:jobId/output",
    requireUpgrade,
    requireTrustedOrigin(deps.origins),
    connectLimit,
    requirePermission("images:pull", ENV),
    socketCap(sockets, "jobs"),
    (c, next) => {
      const envId = c.req.param("envId") ?? "";
      const jobId = c.req.param("jobId") ?? "";
      const found = deps.images.jobs.get(jobId);
      if (!found || found.scope !== envId) throw errors.notFound("No such pull");
      const subscribe = (listener: (event: JobEvent) => void) => deps.images.jobs.subscribeJob(jobId, listener);
      return upgradeWebSocket(() => jobOutputHandler(c as Context<AppEnv>, deps, envId, "images:pull", subscribe))(c as never, next);
    },
  );
}

/** How often a presence socket says it's alive: under the usual 60 s idle timeout of reverse proxies. */
export const PRESENCE_PING_MS = 25_000;

/**
 * Presence: one socket per open tab, carrying a ping and "containers changed
 * in this environment" (SocketRegistry.notify), nothing else. When this
 * process goes away (restart, crash, network) the browser sees it close at
 * once, pauses its requests instead of collecting errors, and reconnects here
 * to learn that the API is back. Without a session it opens and closes at
 * once with session_revoked: a refused upgrade would look like an outage.
 */
function presenceHandler(c: Context<AppEnv>, deps: SocketRouteDeps) {
  const user = c.get("user");
  const session = c.get("session");
  let unregister = () => {};
  let timer: NodeJS.Timeout | undefined;
  return {
    onOpen: (_event: Event, ws: { send(d: string): void; close(code?: number, reason?: string): void }) => {
      if (!user || !session) return ws.close(WS_CLOSE.sessionRevoked, "session_revoked");
      unregister = deps.sockets.add({
        id: randomUUID(),
        kind: "presence",
        userId: user.id,
        sessionId: session.id,
        close: (code, reason) => ws.close(code, reason),
        send: (data) => ws.send(data),
      });
      timer = setInterval(() => ws.send('{"type":"ping"}'), PRESENCE_PING_MS);
      timer.unref();
    },
    onClose: () => {
      clearInterval(timer);
      unregister();
    },
  };
}

/** Job output: backlog first, then live lines in batches; closes when the job finishes. */
function jobOutputHandler(
  c: Context<AppEnv>,
  deps: SocketRouteDeps,
  envId: string,
  permission: Permission,
  subscribe: (listener: (event: JobEvent) => void) => JobSubscription<JobInfo> | null,
) {
  const user = c.get("user");
  const session = c.get("session");
  let unsubscribe = () => {};
  let unregister = () => {};
  let timer: NodeJS.Timeout | undefined;

  return {
    onOpen: (_event: Event, ws: { send(d: string): void; close(code?: number, reason?: string): void; raw?: unknown }) => {
      if (!user || !session) return ws.close(WS_CLOSE.sessionRevoked, "session_revoked");
      const raw = ws.raw as { bufferedAmount: number };
      const send = (msg: JobMessage) => ws.send(JSON.stringify(msg));
      let pending: string[] = [];
      let skipped = 0;
      const flush = () => {
        timer = undefined;
        if (!pending.length) return;
        // A client that can't keep up loses lines, not the server's memory.
        if (raw.bufferedAmount > 1024 * 1024) {
          skipped += pending.length;
        } else {
          if (skipped) send({ type: "skipped", count: skipped });
          skipped = 0;
          send({ type: "lines", lines: pending });
        }
        pending = [];
      };
      const onEvent = (event: JobEvent) => {
        if (event.type === "line") {
          pending.push(event.line);
          if (pending.length >= 500) flush();
          else timer ??= setTimeout(flush, 100);
          return;
        }
        clearTimeout(timer);
        flush();
        send({ type: "finished", job: event.job });
        ws.close(WS_CLOSE.normal, "finished");
      };

      const sub = subscribe(onEvent);
      if (!sub) return ws.close(WS_CLOSE.normal, "finished");
      unsubscribe = sub.unsubscribe;
      unregister = deps.sockets.add({
        id: randomUUID(),
        kind: "jobs",
        userId: user.id,
        sessionId: session.id,
        envId,
        permission,
        close: (code, reason) => ws.close(code, reason),
      });
      send({ type: "job", job: sub.job });
      if (sub.dropped) send({ type: "skipped", count: sub.dropped });
      for (let i = 0; i < sub.backlog.length; i += 500) send({ type: "lines", lines: sub.backlog.slice(i, i + 500) });
      if (sub.job.status !== "running") {
        send({ type: "finished", job: sub.job });
        ws.close(WS_CLOSE.normal, "finished");
      }
    },
    onClose: () => {
      clearTimeout(timer);
      unsubscribe();
      unregister();
    },
  };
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
        // Shutdown kills the shell and records why (exec.ended reason "api_shutdown").
        close: (_code, reason) => session.end(reason === "server_shutdown" ? "api_shutdown" : reason),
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
