import { randomUUID } from "node:crypto";
import { createDb, IN_MEMORY, runMigrations, schema, seedRoles, sql } from "@bulkhead/db";
import type { Role } from "@bulkhead/shared";
import { Hono } from "hono";
import { createApp, mountCore } from "../app.ts";
import { loadConfig } from "../env.ts";
import { createAuth } from "../lib/auth.ts";
import type { AppEnv } from "../lib/context.ts";
import { UnauthenticatedAuditLimiter } from "../modules/audit/limiter.ts";
import { SetupService } from "../modules/auth/service.ts";
import { type DockerClient, DockerClients } from "../modules/environments/docker.ts";
import { HealthMonitor } from "../modules/environments/health.ts";
import { EnvironmentService } from "../modules/environments/service.ts";

export const TEST_IP = "203.0.113.10";
export const ORIGIN = "http://localhost:3000";
export const PASSWORD = "correct-horse-battery-staple";

export const FAKE_VERSION = { Version: "29.10.1", ApiVersion: "1.57", Os: "linux", Arch: "amd64" };
export const FAKE_INFO = {
  Containers: 5,
  ContainersRunning: 3,
  ContainersPaused: 0,
  ContainersStopped: 2,
  Images: 12,
  ServerVersion: "29.10.1",
  OperatingSystem: "Ubuntu 24.04 LTS",
  OSType: "linux",
  KernelVersion: "6.8.0",
  Architecture: "x86_64",
  NCPU: 8,
  MemTotal: 16_000_000_000,
  // Must never leave the API:
  Name: "prod-db-host-07",
  HttpProxy: "http://svc-user:hunter2@proxy.internal:3128",
  DockerRootDir: "/var/lib/docker",
  RegistryConfig: { IndexConfigs: { "registry.internal": { Mirrors: ["https://mirror"] } } },
};

export function onlineDocker(overrides: Partial<DockerClient> = {}): DockerClient {
  return {
    ping: async () => Buffer.from("OK"),
    version: async () => ({ ...FAKE_VERSION }),
    info: async () => ({ ...FAKE_INFO }),
    ...overrides,
  };
}

export function failingDocker(error: Error & { code?: string; statusCode?: number }): DockerClient {
  const fail = async (): Promise<never> => {
    throw error;
  };
  return { ping: fail, version: fail, info: fail };
}

export const errno = (code: string, message = code) => Object.assign(new Error(message), { code });

/** Fake Docker hosts by endpoint. Unknown endpoints refuse the connection. */
export class FakeDocker {
  readonly hosts = new Map<string, DockerClient>();
  readonly created: string[] = [];
  set(endpoint: string, client: DockerClient) {
    this.hosts.set(endpoint, client);
  }
  factory = (endpoint: string): DockerClient => {
    this.created.push(endpoint);
    const host = () => this.hosts.get(endpoint) ?? failingDocker(errno("ECONNREFUSED", `connect ECONNREFUSED ${endpoint}`));
    return { ping: () => host().ping(), version: () => host().version(), info: () => host().info() };
  };
}

/** Real stack on an in-memory DB: migrations, Better Auth, middleware, routes. */
export function createHarness(opts: { rateLimit?: boolean } = {}) {
  const db = createDb(IN_MEMORY);
  runMigrations(db);
  seedRoles(db);

  const config = loadConfig({ NODE_ENV: "test", BULKHEAD_DATA_DIR: "/nonexistent" });
  const auth = createAuth({
    db,
    secret: "test-secret-that-is-long-enough-for-better-auth-0123456789",
    baseUrl: config.auth.baseUrl,
    trustedOrigins: [],
    rateLimit: opts.rateLimit ?? false,
  });
  const setup = new SetupService({ db, auth });

  const clock = { now: Date.parse("2026-12-01T12:00:00Z") };
  const docker = new FakeDocker();
  const clients = new DockerClients(docker.factory);
  const monitor = new HealthMonitor({ db, clients, now: () => new Date(clock.now), log: () => {} });
  const environments = new EnvironmentService({ db, monitor, clients, now: () => new Date(clock.now) });
  const deps = {
    db,
    config,
    version: "test",
    auth,
    setup,
    environments,
    monitor,
    testConnectionLimit: { max: 10, windowMs: 60_000, now: () => clock.now },
    auditLimiter: new UnauthenticatedAuditLimiter({ now: () => clock.now }),
    // Tests pick the "socket" IP with x-test-ip; real deployments use the socket.
    resolveClientIp: (c: { req: { header: (n: string) => string | undefined } }) =>
      c.req.header("x-test-ip") ?? TEST_IP,
    now: () => new Date(clock.now),
  };

  const app = createApp(deps);

  /** Production middleware stack with extra routes, for testing guards. */
  function appWith(register: (app: Hono<AppEnv>) => void) {
    const custom = new Hono<AppEnv>();
    mountCore(custom, deps);
    register(custom);
    return custom;
  }

  async function createUser(rawEmail: string, grants: { role: Role; environmentId?: string }[] = []) {
    // Stored lowercased, like every real account (the shared email schema does this).
    const email = rawEmail.toLowerCase();
    const ctx = await auth.$context;
    const now = new Date();
    const id = randomUUID();
    db.insert(schema.users)
      .values({ id, name: email.split("@")[0] ?? email, email, emailVerified: true, createdAt: now, updatedAt: now })
      .run();
    db.insert(schema.accounts)
      .values({
        id: randomUUID(),
        accountId: id,
        providerId: "credential",
        userId: id,
        password: await ctx.password.hash(PASSWORD),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    for (const grant of grants) {
      db.insert(schema.userRoles)
        .values({
          id: randomUUID(),
          userId: id,
          roleId: grant.role,
          environmentId: grant.environmentId ?? null,
          createdAt: now,
        })
        .run();
    }
    return { id, email };
  }

  function request(
    target: Hono<AppEnv>,
    path: string,
    init: { method?: string; json?: unknown; cookie?: string; ip?: string; headers?: Record<string, string> } = {},
  ) {
    const headers: Record<string, string> = { origin: ORIGIN, ...init.headers };
    if (init.json !== undefined) headers["content-type"] = "application/json";
    if (init.cookie) headers.cookie = init.cookie;
    if (init.ip) headers["x-test-ip"] = init.ip;
    return target.request(path, {
      method: init.method ?? (init.json !== undefined ? "POST" : "GET"),
      headers,
      ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
    });
  }

  async function login(rawEmail: string, password = PASSWORD, target: Hono<AppEnv> = app) {
    const email = rawEmail.toLowerCase();
    const res = await request(target, "/api/auth/sign-in/email", { json: { email, password } });
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    return { res, cookie };
  }

  function auditRows() {
    // Insertion order (all rows share the frozen test clock).
    return db.select().from(schema.auditLog).orderBy(sql`rowid`).all();
  }

  return {
    db,
    auth,
    setup,
    app,
    appWith,
    clock,
    docker,
    clients,
    monitor,
    environments,
    createUser,
    request,
    login,
    auditRows,
  };
}

export type Harness = ReturnType<typeof createHarness>;
