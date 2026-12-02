import type { Db } from "@bulkhead/db";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { contextStorage } from "hono/context-storage";
import { secureHeaders } from "hono/secure-headers";
import type { Config } from "./env.ts";
import { type Auth, authHandler } from "./lib/auth.ts";
import { type ClientIpResolver, createClientIpResolver } from "./lib/client-ip.ts";
import type { AppEnv } from "./lib/context.ts";
import { errors, onError, onNotFound } from "./lib/errors.ts";
import { proxyToNext } from "./lib/next-proxy.ts";
import { sessionMiddleware } from "./lib/session.ts";
import { UnauthenticatedAuditLimiter } from "./modules/audit/limiter.ts";
import { auditMiddleware } from "./modules/audit/middleware.ts";
import { AuditService } from "./modules/audit/query.ts";
import { auditRoutes } from "./modules/audit/routes.ts";
import { meRoutes, setupRoutes } from "./modules/auth/routes.ts";
import { containerRoutes } from "./modules/containers/routes.ts";
import type { ContainerService } from "./modules/containers/service.ts";
import type { HealthMonitor } from "./modules/environments/health.ts";
import { environmentRoutes } from "./modules/environments/routes.ts";
import type { EnvironmentService } from "./modules/environments/service.ts";
import type { SetupService } from "./modules/auth/service.ts";
import { healthRoutes } from "./modules/health/routes.ts";

export interface AppDeps {
  db: Db;
  config: Config;
  version: string;
  auth: Auth;
  setup: SetupService;
  environments: EnvironmentService;
  monitor: HealthMonitor;
  containers: ContainerService;
  /** Injected in tests. */
  auditExportCap?: number;
  /** Injected in tests. */
  revealLimit?: { max: number; windowMs: number; now?: () => number };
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
    .route("/me", meRoutes())
    .route(
      "/audit",
      auditRoutes({
        audit: new AuditService({
          db: deps.db,
          ...(deps.auditExportCap ? { exportCap: deps.auditExportCap } : {}),
        }),
      }),
    )
    .route(
      "/environments",
      environmentRoutes({
        environments: deps.environments,
        monitor: deps.monitor,
        dockerHost: deps.config.dockerHost,
        ...(deps.testConnectionLimit ? { testConnectionLimit: deps.testConnectionLimit } : {}),
      }),
    )
    .route(
      "/environments/:envId/containers",
      containerRoutes({
        containers: deps.containers,
        ...(deps.revealLimit ? { revealLimit: deps.revealLimit } : {}),
      }),
    );
}

/**
 * Error handling, the shared middleware stack and the Better Auth mount.
 * Exported so tests can exercise the exact production stack with extra routes.
 */
export function mountCore(app: Hono<AppEnv>, deps: AppDeps): void {
  const resolveClientIp = deps.resolveClientIp ?? createClientIpResolver(deps.config.trustProxy);

  app.onError(onError);
  app.notFound(onNotFound);

  app.use(contextStorage());
  app.use(secureHeaders());
  app.use(async (c, next) => {
    c.set("clientIp", resolveClientIp(c));
    await next();
  });

  // Order matters: audit wraps everything below, so requests rejected by the
  // body limit, auth or permission checks are still recorded.
  app.use(
    "/api/*",
    auditMiddleware({
      db: deps.db,
      limiter: deps.auditLimiter ?? new UnauthenticatedAuditLimiter(),
      ...(deps.now ? { now: deps.now } : {}),
    }),
  );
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

  app.on(["GET", "POST"], "/api/auth/*", authHandler(deps.auth));
}

export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>();
  mountCore(app, deps);
  app.route("/", buildApi(deps));

  // Unknown API paths must 404 here, never fall through to the UI proxy.
  app.all("/api/*", () => {
    throw errors.notFound();
  });
  app.all("*", proxyToNext(deps.config.nextInternalUrl));

  return app;
}

export type AppType = ReturnType<typeof buildApi>;
