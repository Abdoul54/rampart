import type { Db } from "@rampart/db";
import { createNodeWebSocket } from "@hono/node-ws";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { contextStorage } from "hono/context-storage";
import { secureHeaders } from "hono/secure-headers";
import type { Config } from "./env.ts";
import { type Auth, type AuthEvents, authHandler } from "./lib/auth.ts";
import { type ClientIpResolver, createClientIpResolver } from "./lib/client-ip.ts";
import type { AppEnv } from "./lib/context.ts";
import { errors, onError, onNotFound } from "./lib/errors.ts";
import { proxyToNext } from "./lib/next-proxy.ts";
import { serverErrors } from "./lib/server-errors.ts";
import { sessionMiddleware } from "./lib/session.ts";
import type { SocketRegistry } from "./lib/ws/registry.ts";
import { mountSocketRoutes } from "./lib/ws/routes.ts";
import type { ExecTimeouts } from "./modules/exec/session.ts";
import { UnauthenticatedAuditLimiter } from "./modules/audit/limiter.ts";
import { auditMiddleware } from "./modules/audit/middleware.ts";
import { AuditService } from "./modules/audit/query.ts";
import { auditRoutes } from "./modules/audit/routes.ts";
import { meRoutes, setupRoutes } from "./modules/auth/routes.ts";
import { bulkRoutes } from "./modules/bulk/routes.ts";
import type { BulkService } from "./modules/bulk/service.ts";
import { containerRoutes } from "./modules/containers/routes.ts";
import type { ContainerService } from "./modules/containers/service.ts";
import type { HealthMonitor } from "./modules/environments/health.ts";
import { environmentRoutes } from "./modules/environments/routes.ts";
import type { EnvironmentService } from "./modules/environments/service.ts";
import type { SetupService } from "./modules/auth/service.ts";
import { healthRoutes } from "./modules/health/routes.ts";
import { stackRoutes } from "./modules/stacks/routes.ts";
import { imageRoutes } from "./modules/images/routes.ts";
import type { ImageService } from "./modules/images/service.ts";
import { networkRoutes } from "./modules/networks/routes.ts";
import { notificationRoutes } from "./modules/notifications/routes.ts";
import type { NotificationService } from "./modules/notifications/service.ts";
import { environmentPolicyRoutes, policyRoutes } from "./modules/policies/routes.ts";
import type { PolicyService } from "./modules/policies/service.ts";
import { postureRoutes } from "./modules/posture/routes.ts";
import type { PostureService } from "./modules/posture/service.ts";
import type { NetworkService } from "./modules/networks/service.ts";
import { scannerRoutes, vulnerabilityRoutes } from "./modules/scanner/routes.ts";
import type { ScannerService } from "./modules/scanner/service.ts";
import { environmentDashboardRoutes, fleetRoutes, onboardingRoutes } from "./modules/dashboard/routes.ts";
import type { DashboardService } from "./modules/dashboard/service.ts";
import type { SnapshotService } from "./modules/dashboard/snapshots.ts";
import { volumeRoutes } from "./modules/volumes/routes.ts";
import type { VolumeService } from "./modules/volumes/service.ts";
import type { StackService } from "./modules/stacks/service.ts";
import type { UserNotices } from "./modules/account/notices.ts";
import { accountRoutes } from "./modules/account/routes.ts";
import { agentEnrollRoutes, agentEnvironmentRoutes } from "./modules/agents/routes.ts";
import type { AgentService } from "./modules/agents/service.ts";
import { mountAgentSocket } from "./modules/agents/socket.ts";
import { settingsRoutes } from "./modules/settings/routes.ts";
import type { SettingsService } from "./modules/settings/service.ts";
import type { UserAccess } from "./modules/users/access.ts";
import { linkRoutes, userRoutes } from "./modules/users/routes.ts";
import type { UsersService } from "./modules/users/service.ts";
import type { ChildSupervisor } from "./lib/supervisor.ts";

export interface AppDeps {
  db: Db;
  config: Config;
  version: string;
  auth: Auth;
  /** Failed sign-ins and rate-limit hits (security notifications). */
  authEvents?: AuthEvents;
  setup: SetupService;
  environments: EnvironmentService;
  monitor: HealthMonitor;
  containers: ContainerService;
  stacks: StackService;
  images: ImageService;
  volumes: VolumeService;
  networks: NetworkService;
  /** Bulk start/stop/restart/remove: one background job per environment. */
  bulk: BulkService;
  posture: PostureService;
  policies: PolicyService;
  scanner: ScannerService;
  snapshots: SnapshotService;
  dashboard: DashboardService;
  sockets: SocketRegistry;
  settings: SettingsService;
  access: UserAccess;
  users: UsersService;
  /** One-time notes per user (the 2FA recommendation, the 0.8 upgrade). */
  notices: UserNotices;
  notifications: NotificationService;
  /** Agent environments: enrollment, the agents' keys, their tunnels. */
  agents: AgentService;
  /** Injected in tests. */
  enrollLimit?: { max: number; windowMs: number; now?: () => number };
  /** Injected in tests. */
  agentConnectLimit?: { max: number; windowMs: number; now?: () => number };
  /** Injected in tests. */
  notificationTestLimit?: { max: number; windowMs: number; now?: () => number };
  /** Quick-try mode (Docker socket mounted into Rampart's own container): the UI shows a banner. */
  dockerAccess?: "proxy" | "direct-socket";
  /** The UI server this process supervises (the image); absent in development. */
  ui?: ChildSupervisor | null;
  /** Injected in tests. */
  linkLimit?: { max: number; windowMs: number; now?: () => number };
  /** Injected in tests. */
  passwordLimit?: { max: number; windowMs: number; now?: () => number };
  /** Injected in tests. */
  evaluateLimit?: { max: number; windowMs: number; now?: () => number };
  /** Injected in tests. */
  scanLimit?: { max: number; windowMs: number; now?: () => number };
  /** Injected in tests. */
  pullLimit?: { max: number; windowMs: number; now?: () => number };
  /** Injected in tests. */
  execTimeouts?: ExecTimeouts;
  /** Injected in tests. */
  wsConnectLimit?: { max: number; windowMs: number; now?: () => number };
  /** Injected in tests. */
  auditExportCap?: number;
  /** Injected in tests. */
  revealLimit?: { max: number; windowMs: number; now?: () => number };
  /** Injected in tests. */
  stackValidateLimit?: { max: number; windowMs: number; now?: () => number };
  /** Injected in tests. */
  testConnectionLimit?: { max: number; windowMs: number; now?: () => number };
  auditLimiter?: UnauthenticatedAuditLimiter;
  /** Override for tests; defaults to socket / trusted-proxy resolution. */
  resolveClientIp?: ClientIpResolver;
  /** Override for tests. */
  now?: () => Date;
}

/** Typed API surface. Chained so Hono RPC (`hc<AppType>`) can infer every route. */
function buildApi(deps: AppDeps) {
  return new Hono<AppEnv>()
    .basePath("/api")
    .route("/health", healthRoutes(deps))
    .route("/setup", setupRoutes(deps))
    .route("/me", meRoutes({ dockerAccess: deps.dockerAccess ?? "proxy", notices: deps.notices }))
    .route(
      "/me",
      accountRoutes({
        db: deps.db,
        auth: deps.auth,
        users: deps.users,
        notices: deps.notices,
        ...(deps.passwordLimit ? { passwordLimit: deps.passwordLimit } : {}),
        ...(deps.now ? { now: deps.now } : {}),
      }),
    )
    .route("/users", userRoutes({ users: deps.users }))
    .route("/links", linkRoutes({ users: deps.users, ...(deps.linkLimit ? { limit: deps.linkLimit } : {}) }))
    .route("/settings", settingsRoutes({ settings: deps.settings }))
    .route(
      "/notifications",
      notificationRoutes({ notifications: deps.notifications, ...(deps.notificationTestLimit ? { testLimit: deps.notificationTestLimit } : {}) }),
    )
    .route(
      "/audit",
      auditRoutes({
        audit: new AuditService({
          db: deps.db,
          ...(deps.auditExportCap ? { exportCap: deps.auditExportCap } : {}),
        }),
        notify: (fact) => deps.notifications.emit(fact),
      }),
    )
    .route(
      "/environments",
      environmentRoutes({
        environments: deps.environments,
        monitor: deps.monitor,
        dockerHost: deps.config.dockerHost,
        agentView: (envId, opts) => deps.agents.view(envId, opts),
        ...(deps.testConnectionLimit ? { testConnectionLimit: deps.testConnectionLimit } : {}),
      }),
    )
    .route("/environments", agentEnvironmentRoutes({ agents: deps.agents, monitor: deps.monitor, version: deps.version }))
    .route("/agents", agentEnrollRoutes({ agents: deps.agents, ...(deps.enrollLimit ? { enrollLimit: deps.enrollLimit } : {}) }))
    .route(
      "/environments/:envId/containers",
      containerRoutes({
        containers: deps.containers,
        ...(deps.revealLimit ? { revealLimit: deps.revealLimit } : {}),
      }),
    )
    .route(
      "/environments/:envId/stacks",
      stackRoutes({
        stacks: deps.stacks,
        policies: deps.policies,
        posture: deps.posture,
        ...(deps.stackValidateLimit ? { validateLimit: deps.stackValidateLimit } : {}),
      }),
    )
    .route(
      "/environments/:envId/images",
      imageRoutes({ images: deps.images, ...(deps.pullLimit ? { pullLimit: deps.pullLimit } : {}) }),
    )
    .route("/environments/:envId/volumes", volumeRoutes({ volumes: deps.volumes }))
    .route("/environments/:envId/networks", networkRoutes({ networks: deps.networks }))
    .route("/environments/:envId/bulk", bulkRoutes({ bulk: deps.bulk }))
    .route(
      "/environments/:envId/posture",
      postureRoutes({ posture: deps.posture, ...(deps.evaluateLimit ? { evaluateLimit: deps.evaluateLimit } : {}) }),
    )
    .route(
      "/environments/:envId/vulnerabilities",
      vulnerabilityRoutes({ scanner: deps.scanner, ...(deps.scanLimit ? { scanLimit: deps.scanLimit } : {}) }),
    )
    .route("/scanner", scannerRoutes({ scanner: deps.scanner }))
    .route("/policies", policyRoutes({ policies: deps.policies }))
    .route(
      "/environments/:envId/policy",
      environmentPolicyRoutes({ environments: deps.environments, policies: deps.policies, stacks: deps.stacks, posture: deps.posture }),
    )
    .route("/environments/:envId/dashboard", environmentDashboardRoutes({ dashboard: deps.dashboard, snapshots: deps.snapshots }))
    .route("/fleet", fleetRoutes({ dashboard: deps.dashboard }))
    .route("/me/onboarding", onboardingRoutes({ dashboard: deps.dashboard }));
}

/**
 * Error handling, the shared middleware stack and the Better Auth mount.
 * Exported so tests can exercise the exact production stack with extra routes.
 */
export function mountCore(app: Hono<AppEnv>, deps: AppDeps): void {
  const resolveClientIp = deps.resolveClientIp ?? createClientIpResolver(deps.config.trustProxy);

  app.onError(onError);
  app.notFound(onNotFound);

  app.use(serverErrors());
  app.use(contextStorage());
  app.use(secureHeaders());
  app.use(async (c, next) => {
    c.set("clientIp", resolveClientIp(c));
    await next();
  });

  // Order matters: audit wraps everything below, so requests rejected by the
  // body limit, auth or permission checks are still recorded.
  const audit = auditMiddleware({
    db: deps.db,
    limiter: deps.auditLimiter ?? new UnauthenticatedAuditLimiter(),
    ...(deps.now ? { now: deps.now } : {}),
  });
  app.use("/api/*", audit);
  app.use("/ws/*", audit);
  app.use(
    "/api/*",
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: () => {
        throw errors.payloadTooLarge();
      },
    }),
  );
  app.use("/api/*", sessionMiddleware(deps));
  app.use("/ws/*", sessionMiddleware(deps));

  const handleAuth = authHandler(deps.auth, deps.authEvents);
  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    const res = await handleAuth(c);
    // Sign-out, session revocation, password change...: re-check this user's
    // open sockets right away instead of waiting for the periodic check.
    const user = c.get("user");
    if (c.req.method === "POST" && user && res.status < 400) deps.sockets.revalidateUser(user.id);
    return res;
  });
}

export function createApp(input: AppDeps) {
  // One limiter for every anonymous failure (HTTP and agent handshakes).
  const deps: AppDeps = { ...input, auditLimiter: input.auditLimiter ?? new UnauthenticatedAuditLimiter() };
  const app = new Hono<AppEnv>();
  const ws = createNodeWebSocket({ app });
  // Terminal input is keystrokes and log sockets receive nothing: don't let a
  // client make the server buffer ws's default 100 MiB per message. Agent
  // tunnels split their frames to this size too (packages/tunnel).
  ws.wss.options.maxPayload = 64 * 1024;

  mountCore(app, deps);
  app.route("/", buildApi(deps));
  mountSocketRoutes(app, {
    db: deps.db,
    containers: deps.containers,
    stacks: deps.stacks,
    images: deps.images,
    sockets: deps.sockets,
    upgradeWebSocket: ws.upgradeWebSocket,
    origins: {
      origins: deps.config.auth.pinned ? [deps.config.auth.baseUrl, ...deps.config.auth.trustedOrigins] : deps.config.auth.trustedOrigins,
      sameOrigin: deps.config.auth.sameOrigin,
      trustProxy: deps.config.trustProxy,
    },
    ...(deps.execTimeouts ? { execTimeouts: deps.execTimeouts } : {}),
    ...(deps.wsConnectLimit ? { connectRateLimit: deps.wsConnectLimit } : {}),
  });

  mountAgentSocket(app, {
    db: deps.db,
    agents: deps.agents,
    upgradeWebSocket: ws.upgradeWebSocket,
    auditLimiter: deps.auditLimiter ?? new UnauthenticatedAuditLimiter(),
    ...(deps.agentConnectLimit ? { connectLimit: deps.agentConnectLimit } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });

  // Unknown API and socket paths must 404 here, never fall through to the UI proxy.
  app.all("/api/*", () => {
    throw errors.notFound();
  });
  app.all("/ws/*", () => {
    throw errors.notFound();
  });
  app.all("*", proxyToNext(deps.config.nextInternalUrl, deps.ui));

  return Object.assign(app, { injectWebSocket: ws.injectWebSocket });
}

export type AppType = ReturnType<typeof buildApi>;
