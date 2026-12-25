import { randomUUID } from "node:crypto";
import { createDb, type Db, IN_MEMORY, runMigrations, schema, seedRoles, sql } from "@rampart/db";
import type { Role } from "@rampart/shared";
import { Hono } from "hono";
import { createApp, mountCore } from "../app.ts";
import { loadConfig } from "../env.ts";
import { createAuth } from "../lib/auth.ts";
import type { AppEnv } from "../lib/context.ts";
import { UnauthenticatedAuditLimiter } from "../modules/audit/limiter.ts";
import { SetupService } from "../modules/auth/service.ts";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { type Duplex, duplexPair, PassThrough } from "node:stream";
import { serve } from "@hono/node-server";
import { createServer as createHttpsServer } from "node:https";
import { createAgents } from "../modules/agents/wire.ts";
import { WebSocket } from "ws";
import { SocketRegistry } from "../lib/ws/registry.ts";
import type { ExecTimeouts } from "../modules/exec/session.ts";
import { type DockerClient, DockerClients, type ExecCreateOptions } from "../modules/environments/docker.ts";
import { CLEANUP_SCRIPT } from "../modules/exec/wrapper.ts";
import { HealthMonitor } from "../modules/environments/health.ts";
import { EnvironmentService } from "../modules/environments/service.ts";
import { ContainerService } from "../modules/containers/service.ts";
import { StatsSampler } from "../modules/containers/stats.ts";
import { mkdtempSync } from "node:fs";
import { createDashboard } from "../modules/dashboard/wire.ts";
import { createUserManagement } from "../modules/users/wire.ts";
import { ScannerService } from "../modules/scanner/service.ts";
import { connectScannerToAgents } from "../modules/scanner/wire.ts";
import { FakeTrivy } from "./fake-trivy.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliComposeRunner, type ComposeResult, type ComposeRunner, type ComposeRunOptions } from "../modules/stacks/compose.ts";
import { StackJobs } from "../modules/stacks/jobs.ts";
import { StackService } from "../modules/stacks/service.ts";
import { FakeResources } from "./fake-resources.ts";
import { JobRunner } from "../lib/jobs.ts";
import { ImageService } from "../modules/images/service.ts";
import { NetworkService } from "../modules/networks/service.ts";
import { PostureEvaluator } from "../modules/posture/evaluator.ts";
import { PostureService } from "../modules/posture/service.ts";
import { PolicyService } from "../modules/policies/service.ts";
import { VolumeService } from "../modules/volumes/service.ts";
import { BulkService } from "../modules/bulk/service.ts";
import type { PacerOptions } from "../lib/pacer.ts";
import { createAuthEvents } from "../lib/auth.ts";
import { SecretBox } from "../lib/secret-box.ts";
import type { OutboundRequest, OutboundResponse } from "../lib/outbound/http.ts";
import type { SmtpMessage } from "../lib/outbound/smtp.ts";
import type { Outbound } from "../modules/notifications/senders.ts";
import { connectNotificationSources, createNotifications } from "../modules/notifications/wire.ts";

export const TEST_SECRET_KEY = "test-secret-key-that-is-long-enough-0123456789";

/**
 * Stands in for the network: records every request and email, and answers
 * with `handler` (default: 200 "ok").
 */
export class FakeOutbound implements Outbound {
  readonly requests: OutboundRequest[] = [];
  readonly mails: SmtpMessage[] = [];
  handler: (req: OutboundRequest) => Promise<OutboundResponse> | OutboundResponse = () => ({ status: 200, headers: {}, body: "ok" });
  mailHandler: (msg: SmtpMessage) => Promise<{ response: string }> | { response: string } = () => ({ response: "250 OK" });

  request = async (req: OutboundRequest): Promise<OutboundResponse> => {
    this.requests.push(req);
    return this.handler(req);
  };

  sendMail = async (msg: SmtpMessage): Promise<{ response: string }> => {
    this.mails.push(msg);
    return this.mailHandler(msg);
  };
}

/**
 * Stands in for the docker compose CLI. Records every run; `handler` decides
 * what each one prints and returns (default: one line, exit 0).
 */
export class FakeComposeRunner implements ComposeRunner {
  installed: string | null = "2.40.0";
  readonly runs: ComposeRunOptions[] = [];
  handler: (opts: ComposeRunOptions) => Promise<ComposeResult> | ComposeResult = (opts) => {
    opts.onLine?.(`ran ${opts.args.join(" ")}`);
    return { exitCode: 0 };
  };

  async run(opts: ComposeRunOptions): Promise<ComposeResult> {
    this.runs.push(opts);
    return this.handler(opts);
  }

  async version(): Promise<string | null> {
    return this.installed;
  }

  /** Runs other than validation (`config --quiet`). */
  jobRuns(): string[] {
    return this.runs.filter((r) => r.args[0] !== "config").map((r) => r.args.join(" "));
  }
}

export const TEST_IP = "203.0.113.10";
export const ORIGIN = "http://localhost:3000";
export const PASSWORD = "correct-horse-battery-staple";

/**
 * The scrypt hash of PASSWORD, computed once per test process. Hashing costs
 * ~70 ms of CPU and suites create several users per test, which pushed
 * integration tests past the timeout when the machine was busy. Sign-in still
 * verifies it with real scrypt; only the per-user salt is shared.
 */
let passwordHash: Promise<string> | null = null;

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

type Json = Record<string, unknown>;
type DockerError = Error & { code?: string; statusCode?: number; json?: { message: string } };

export const dockerHttpError = (statusCode: number, message: string): DockerError =>
  Object.assign(new Error(`(HTTP code ${statusCode}) ${message}`), { statusCode, json: { message } });

export interface FakeContainerSpec {
  id?: string;
  name: string;
  image?: string;
  state?: "running" | "exited" | "paused" | "created" | "restarting";
  status?: string;
  labels?: Record<string, string>;
  env?: string[];
  cmd?: string[];
  entrypoint?: string[] | null;
  healthcheck?: string[];
  health?: "healthy" | "unhealthy" | "starting";
  tty?: boolean;
  privileged?: boolean;
  user?: string;
  ports?: { IP?: string; PrivatePort: number; PublicPort?: number; Type?: string }[];
  /** Image id it was created from (default sha256:abc). */
  imageId?: string;
  /** Named volumes it mounts. */
  mounts?: string[];
  /** Networks it's attached to, by name (default ["bridge"]). */
  networks?: string[];
  /** DNS aliases on each of its networks (compose adds the service name). */
  aliases?: string[];
  /** Merged into the inspect's HostConfig (posture rules). */
  hostConfig?: Record<string, unknown>;
  /** Replaces the inspect's Mounts. */
  inspectMounts?: Json[];
  /** User PID 1 runs as in `docker top` (default: `user`, or root when unset). null: PID 1 isn't listed. */
  processUser?: string | null;
}

/** An in-memory Docker Engine: containers, recorded calls, injectable failures. */
/** An exec created on the fake engine: what was asked for, and its live state. */
export interface FakeExecRecord {
  id: string;
  containerId: string;
  opts: ExecCreateOptions;
  isCleanup: boolean;
  running: boolean;
  exitCode: number | null;
  resizes: { w: number; h: number }[];
  /** The test's end of the shell's attached stream. */
  peer?: Duplex;
  input: Buffer[];
}

export class FakeEngine {
  readonly logStreams = new Map<string, PassThrough>();
  readonly logBuffers = new Map<string, Buffer>();
  readonly logCalls: { id: string; opts: Record<string, unknown> }[] = [];
  readonly execs: FakeExecRecord[] = [];
  /** What the fake shell prints on start: the wrapper's PID marker, then a prompt. */
  shellGreeting = "RAMPART_PID=42\r\n/ # ";
  failNextExecStart: Error | null = null;

  /** The follow stream of a container's logs (created on first use). */
  logStream(id: string): PassThrough {
    let stream = this.logStreams.get(id);
    if (!stream) {
      stream = new PassThrough();
      this.logStreams.set(id, stream);
    }
    return stream;
  }

  shells(): FakeExecRecord[] {
    return this.execs.filter((e) => !e.isCleanup);
  }

  cleanups(): FakeExecRecord[] {
    return this.execs.filter((e) => e.isCleanup);
  }

  readonly containers = new Map<string, { spec: Required<Pick<FakeContainerSpec, "id" | "name">> & FakeContainerSpec; cpuTotal: number }>();
  readonly calls: { id: string; op: string; opts?: unknown }[] = [];
  readonly failNext = new Map<string, DockerError>();
  statsGate: (() => Promise<void>) | null = null;
  /** Holds a lifecycle call (start, stop, remove…) until it resolves. */
  opGate: ((name: string, op: string) => Promise<void>) | null = null;
  opsInFlight = 0;
  opsMaxInFlight = 0;
  statsInFlight = 0;
  statsMaxInFlight = 0;
  statsCalls = 0;
  systemCpu = 1_000_000_000;
  /** Images, volumes and networks; usage comes from the containers above. */
  readonly resources = new FakeResources(() =>
    [...this.containers.values()].map(({ spec }) => ({
      id: spec.id,
      name: spec.name,
      state: spec.state ?? "running",
      imageId: spec.imageId ?? "sha256:abc",
      mounts: spec.mounts ?? [],
      networks: spec.networks ?? ["bridge"],
    })),
  );

  add(spec: FakeContainerSpec) {
    const id = spec.id ?? `${spec.name.replace(/[^a-f0-9]/g, "a").padEnd(12, "0")}${"0".repeat(52)}`.slice(0, 64);
    this.containers.set(id, { spec: { ...spec, id }, cpuTotal: 0 });
    return id;
  }

  #find(ref: string) {
    for (const entry of this.containers.values()) {
      if (entry.spec.id === ref || entry.spec.name === ref || entry.spec.id.startsWith(ref)) return entry;
    }
    throw dockerHttpError(404, `No such container: ${ref}`);
  }

  #summary({ spec }: { spec: FakeContainerSpec & { id: string } }): Json {
    const state = spec.state ?? "running";
    return {
      Id: spec.id,
      Names: [`/${spec.name}`],
      Image: spec.image ?? "nginx:1.27",
      ImageID: spec.imageId ?? "sha256:abc",
      Mounts: (spec.mounts ?? []).map((name) => ({ Type: "volume", Name: name, Destination: `/mnt/${name}`, RW: true })),
      NetworkSettings: {
        Networks: Object.fromEntries((spec.networks ?? ["bridge"]).map((n) => [n, { NetworkID: this.resources.networkId(n) }])),
      },
      State: state,
      Status: spec.status ?? (state === "running" ? "Up 3 hours" : "Exited (0) 2 days ago"),
      Created: 1_764_000_000,
      Ports: spec.ports ?? [],
      Labels: spec.labels ?? {},
      ...(spec.health ? { Health: { Status: spec.health, FailingStreak: 0 } } : {}),
    };
  }

  #inspect({ spec }: { spec: FakeContainerSpec & { id: string } }): Json {
    return {
      Id: spec.id,
      Name: `/${spec.name}`,
      Created: "2026-11-24T10:00:00Z",
      Image: spec.imageId ?? "sha256:abc",
      RestartCount: 0,
      State: {
        Status: spec.state ?? "running",
        Running: (spec.state ?? "running") === "running",
        Pid: (spec.state ?? "running") === "running" ? 4242 : 0,
        StartedAt: "2026-11-30T09:00:00Z",
        FinishedAt: "0001-01-01T00:00:00Z",
        ExitCode: 0,
        OOMKilled: false,
        ...(spec.health ? { Health: { Status: spec.health, FailingStreak: 0 } } : {}),
      },
      Config: {
        Image: spec.image ?? "nginx:1.27",
        Env: spec.env ?? [],
        Cmd: spec.cmd ?? [],
        Entrypoint: spec.entrypoint ?? null,
        Labels: spec.labels ?? {},
        User: spec.user ?? "",
        Tty: spec.tty ?? false,
        ...(spec.healthcheck ? { Healthcheck: { Test: spec.healthcheck } } : {}),
      },
      HostConfig: {
        RestartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 },
        Memory: 0,
        NanoCpus: 0,
        Privileged: spec.privileged ?? false,
        ReadonlyRootfs: false,
        LogConfig: { Type: "splunk", Config: { "splunk-token": "log-driver-secret-value" } },
        ...spec.hostConfig,
      },
      NetworkSettings: {
        Ports: { "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "8080" }] },
        Networks: Object.fromEntries(
          (spec.networks ?? ["bridge"]).map((n) => [
            n,
            {
              NetworkID: this.resources.networkId(n),
              IPAddress: "172.17.0.2",
              Gateway: "172.17.0.1",
              Aliases: spec.aliases ?? null,
              DNSNames: n === "bridge" ? null : [spec.name, spec.id.slice(0, 12), ...(spec.aliases ?? [])],
            },
          ]),
        ),
      },
      Mounts: spec.inspectMounts ?? [{ Type: "volume", Name: "data", Source: "/var/lib/docker/volumes/data/_data", Destination: "/data", RW: true }],
    };
  }

  /** Open GET /events streams. */
  readonly eventStreams = new Set<PassThrough>();
  eventsCalls = 0;
  failEvents: Error | null = null;

  /** Send a container event to every open events stream. */
  emitEvent(action: string, id: string): void {
    const line = `${JSON.stringify({ Type: "container", Action: action, Actor: { ID: id, Attributes: {} }, time: 1_764_000_000 })}\n`;
    for (const stream of this.eventStreams) stream.write(line);
  }

  /** The daemon drops every events connection (restart, proxy timeout). */
  dropEvents(): void {
    for (const stream of this.eventStreams) stream.end();
    this.eventStreams.clear();
  }

  client(): Omit<DockerClient, "ping" | "version" | "info"> {
    return {
      ...this.resources.client(),
      getEvents: async ({ abortSignal }) => {
        this.eventsCalls++;
        if (this.failEvents) throw this.failEvents;
        const stream = new PassThrough();
        this.eventStreams.add(stream);
        stream.on("close", () => this.eventStreams.delete(stream));
        abortSignal?.addEventListener("abort", () => stream.destroy());
        return stream;
      },
      listContainers: async ({ all }) =>
        [...this.containers.values()]
          .filter((c) => all || (c.spec.state ?? "running") === "running")
          .map((c) => this.#summary(c)),
      getContainer: (ref) => {
        const op = async (name: string, opts?: unknown) => {
          const entry = this.#find(ref);
          this.calls.push({ id: entry.spec.id, op: name, ...(opts !== undefined ? { opts } : {}) });
          this.opsInFlight++;
          this.opsMaxInFlight = Math.max(this.opsMaxInFlight, this.opsInFlight);
          try {
            if (this.opGate) await this.opGate(entry.spec.name, name);
          } finally {
            this.opsInFlight--;
          }
          // One container's failure (`stop:web`), or the next call's, whichever container it is.
          for (const key of [`${name}:${entry.spec.name}`, name]) {
            const fail = this.failNext.get(key);
            if (!fail) continue;
            this.failNext.delete(key);
            throw fail;
          }
          return entry;
        };
        return {
          inspect: async () => this.#inspect(this.#find(ref)),
          top: async (o) => {
            const { spec } = this.#find(ref);
            this.calls.push({ id: spec.id, op: "top", opts: o });
            const user = spec.processUser === undefined ? spec.user?.split(":")[0] || "root" : spec.processUser;
            return { Titles: ["PID", "USER"], Processes: user === null ? [] : [["4242", user], ["4300", "nobody"]] };
          },
          start: () => op("start"),
          stop: (o) => op("stop", o),
          restart: (o) => op("restart", o),
          kill: (o) => op("kill", o),
          remove: async (o) => {
            const entry = await op("remove", o);
            this.containers.delete(entry.spec.id);
          },
          logs: async (o) => {
            const entry = this.#find(ref);
            this.logCalls.push({ id: entry.spec.id, opts: { ...o } });
            return o.follow ? this.logStream(entry.spec.id) : (this.logBuffers.get(entry.spec.id) ?? Buffer.alloc(0));
          },
          exec: async (opts) => {
            const entry = this.#find(ref);
            const record: FakeExecRecord = {
              id: `exec-${this.execs.length + 1}`,
              containerId: entry.spec.id,
              opts,
              isCleanup: opts.Cmd[2] === CLEANUP_SCRIPT,
              running: false,
              exitCode: null,
              resizes: [],
              input: [],
            };
            this.execs.push(record);
            return {
              inspect: async () => ({ Running: record.running, ExitCode: record.exitCode }),
              resize: async (size) => {
                record.resizes.push(size);
              },
              start: async () => {
                if (record.isCleanup) {
                  // The cleanup kills every shell carrying its marker.
                  const marker = record.opts.Cmd[5];
                  for (const shell of this.shells()) {
                    if (shell.opts.Env?.includes(`RAMPART_EXEC=${marker}`) && shell.running) {
                      shell.running = false;
                      shell.exitCode = 137;
                      shell.peer?.end();
                    }
                  }
                  const done = new PassThrough();
                  done.end();
                  return done;
                }
                if (this.failNextExecStart) {
                  const error = this.failNextExecStart;
                  this.failNextExecStart = null;
                  throw error;
                }
                const [server, peer] = duplexPair();
                record.peer = peer;
                record.running = true;
                peer.on("data", (chunk: Buffer) => record.input.push(Buffer.from(chunk)));
                peer.on("error", () => {});
                server.on("error", () => {});
                if (this.shellGreeting) peer.write(this.shellGreeting);
                return server;
              },
            };
          },
          stats: async (o) => {
            const entry = this.#find(ref);
            this.statsCalls++;
            this.statsInFlight++;
            this.statsMaxInFlight = Math.max(this.statsMaxInFlight, this.statsInFlight);
            try {
              if (this.statsGate) await this.statsGate();
              entry.cpuTotal += 50_000_000; // 5% of one CPU per 1e9 system ns
              this.systemCpu += 1_000_000_000;
              const cpu = { cpu_usage: { total_usage: entry.cpuTotal }, system_cpu_usage: this.systemCpu, online_cpus: 1 };
              return {
                cpu_stats: cpu,
                precpu_stats: o["one-shot"] ? {} : { cpu_usage: { total_usage: entry.cpuTotal - 50_000_000 }, system_cpu_usage: this.systemCpu - 1_000_000_000, online_cpus: 1 },
                memory_stats: { usage: 300 * 1024 ** 2, limit: 2 * 1024 ** 3, stats: { inactive_file: 100 * 1024 ** 2 } },
                networks: { eth0: { rx_bytes: 1000, tx_bytes: 2000 } },
                blkio_stats: { io_service_bytes_recursive: [{ op: "read", value: 10 }, { op: "write", value: 20 }] },
                pids_stats: { current: 4 },
              };
            } finally {
              this.statsInFlight--;
            }
          },
        };
      },
    };
  }
}

export function onlineDocker(overrides: Partial<DockerClient> = {}, engine = new FakeEngine()): DockerClient {
  return {
    ping: async () => Buffer.from("OK"),
    version: async () => ({ ...FAKE_VERSION }),
    info: async () => ({ ...FAKE_INFO }),
    ...engine.client(),
    ...overrides,
  };
}

export function failingDocker(error: DockerError): DockerClient {
  const fail = async (): Promise<never> => {
    throw error;
  };
  // Every method fails; get*() handles (container, image, ...) fail on every call too.
  const handle = new Proxy({}, { get: (_t, prop) => (prop === "then" ? undefined : fail) });
  return new Proxy({} as DockerClient, {
    get: (_t, prop) => (prop === "then" ? undefined : typeof prop === "string" && prop.startsWith("get") ? () => handle : fail),
  });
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
    const host = () =>
      this.hosts.get(endpoint) ?? failingDocker(errno("ECONNREFUSED", `connect ECONNREFUSED ${endpoint}`));
    // Forward every call to whatever host is registered at call time.
    return new Proxy({} as DockerClient, {
      get: (_t, prop) =>
        prop === "then" ? undefined : (...args: unknown[]) => (host() as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[prop]?.(...args),
    });
  };
}

/** Real stack on an in-memory DB: migrations, Better Auth, middleware, routes. */
export function createHarness(
  opts: {
    rateLimit?: boolean;
    selfContainerId?: string;
    auditExportCap?: number;
    execTimeouts?: ExecTimeouts;
    wsConnectLimit?: { max: number; windowMs: number };
    stackValidateLimit?: { max: number; windowMs: number };
    evaluateLimit?: { max: number; windowMs: number };
    scanConcurrency?: number;
    scanTimeoutMs?: number;
    /** SCAN_AGENT_MAX_MB, in bytes. */
    scanAgentMaxBytes?: number;
    scanLimit?: { max: number; windowMs: number };
    linkLimit?: { max: number; windowMs: number };
    passwordLimit?: { max: number; windowMs: number };
    /** Who must use 2FA (nobody by default, as on a new install). */
    require2fa?: "admins" | "everyone";
    /** No BETTER_AUTH_URL: each request's own origin is trusted (the 0.2 default in production). */
    sameOrigin?: boolean;
    /** __Secure- cookies, as in production. */
    secureCookies?: boolean;
    /** Quick-try mode (socket mounted into Rampart's own container). */
    dockerAccess?: "proxy" | "direct-socket";
    /** DOCKER_HOST (protected from outbound requests). */
    dockerHost?: string;
    /** Use the real guarded network client instead of FakeOutbound. */
    realOutbound?: boolean;
    /** With realOutbound: addresses the guard lets through (a mock server on loopback). */
    testAllow?: (address: string, port: number) => boolean;
    /** Where agents reach Rampart by default (BETTER_AUTH_URL when it is https). */
    agentUrl?: string | null;
    enrollLimit?: { max: number; windowMs: number };
    agentConnectLimit?: { max: number; windowMs: number };
    /** How often open agent tunnels are re-checked. */
    agentRevalidateMs?: number;
    /** How fast a bulk action goes on an agent environment. */
    bulkAgentPace?: PacerOptions;
    /** Real dockerode clients (the *.docker.test.ts suites), instead of FakeDocker. */
    realDocker?: boolean;
    /** The real `docker compose` runner, instead of FakeComposeRunner. */
    realCompose?: boolean;
    /** A database from an older version (upgrade tests); it's migrated here. Default: a new one. */
    db?: Db;
  } = {},
) {
  const db = opts.db ?? createDb(IN_MEMORY);
  runMigrations(db);
  seedRoles(db);

  // Pinned to ORIGIN, like before 0.2; the same-origin mode has its own tests (origin.test.ts).
  const config = loadConfig({ NODE_ENV: "test", RAMPART_DATA_DIR: "/nonexistent", ...(opts.sameOrigin ? {} : { BETTER_AUTH_URL: ORIGIN }) });
  const authEvents = createAuthEvents();
  const auth = createAuth({
    db,
    events: authEvents,
    secret: "test-secret-that-is-long-enough-for-better-auth-0123456789",
    baseUrl: config.auth.baseUrl,
    trustedOrigins: [],
    sameOrigin: config.auth.sameOrigin,
    ...(opts.secureCookies !== undefined ? { secureCookies: opts.secureCookies } : {}),
    rateLimit: opts.rateLimit ?? false,
  });
  const setup = new SetupService({ db, auth });

  const clock = { now: Date.parse("2026-12-01T12:00:00Z") };
  const docker = new FakeDocker();
  const clients = opts.realDocker ? new DockerClients() : new DockerClients(docker.factory);
  const monitor = new HealthMonitor({ db, clients, now: () => new Date(clock.now), log: () => {} });
  const environments = new EnvironmentService({ db, monitor, clients, now: () => new Date(clock.now) });
  const policies = new PolicyService({ db, environments, now: () => new Date(clock.now) });
  const sampler = new StatsSampler({ now: () => clock.now });
  const containers = new ContainerService({
    environments,
    clients,
    sampler,
    selfContainerId: opts.selfContainerId ?? null,
    now: () => new Date(clock.now),
  });
  const fakeCompose = new FakeComposeRunner();
  const compose = opts.realCompose ? new CliComposeRunner("docker") : fakeCompose;
  const stacksDir = mkdtempSync(join(tmpdir(), "rp-stacks-"));
  const stacks = new StackService({
    db,
    environments,
    containers,
    clients,
    runner: compose,
    jobs: new StackJobs({ now: () => new Date(clock.now) }),
    checkpointMs: 25,
    stacksDir,
    policies,
    now: () => new Date(clock.now),
  });
  const selfContainerId = opts.selfContainerId ?? null;
  const images = new ImageService({ db, environments, clients, jobs: new JobRunner<"pull">({ now: () => new Date(clock.now) }), selfContainerId });
  const volumes = new VolumeService({ environments, clients, selfContainerId, now: () => clock.now });
  const networks = new NetworkService({ environments, clients, selfContainerId });
  const evaluator = new PostureEvaluator({ db, environments, clients, selfContainerId, now: () => new Date(clock.now), log: () => {} });
  const posture = new PostureService({ db, environments, clients, evaluator, now: () => new Date(clock.now) });
  const trivy = new FakeTrivy();
  const scanDir = mkdtempSync(join(tmpdir(), "rp-scan-"));
  const scannerDeps = {
    db,
    environments,
    clients,
    trivy,
    config: {
      ...config.scanner,
      concurrency: opts.scanConcurrency ?? 2,
      timeoutMs: opts.scanTimeoutMs ?? config.scanner.timeoutMs,
      agentExportMaxBytes: opts.scanAgentMaxBytes ?? config.scanner.agentExportMaxBytes,
      cacheDir: join(scanDir, "trivy"),
      tmpDir: join(scanDir, "tmp"),
    },
    now: () => new Date(clock.now),
    log: () => {},
  };
  const scanner = new ScannerService(scannerDeps);
  evaluator.imageFacts = (envId, items) => scanner.imageFacts(envId, items);
  stacks.imageFacts = (envId, items) => scanner.imageFacts(envId, items, { markSeen: false });
  posture.policyFor = (envId, project) => policies.policyForProject(envId, project);
  images.onPulled = (envId, imageId, ref, actor) => scanner.onPulled(envId, imageId, ref, actor);
  const sockets = new SocketRegistry({ db, now: () => new Date(clock.now) });
  const { settings, access, users, notices } = createUserManagement({ db, auth, authEvents, sockets, now: () => new Date(clock.now) });
  const bulk = new BulkService({
    db,
    environments,
    containers,
    images,
    volumes,
    networks,
    access,
    ...(opts.bulkAgentPace ? { agentPace: opts.bulkAgentPace } : {}),
    now: () => new Date(clock.now),
  });
  const { snapshots, dashboard } = createDashboard({ db, environments, posture, evaluator, scanner, notices, now: () => new Date(clock.now) });
  if (opts.require2fa) settings.update({ "security.require_2fa": opts.require2fa }, null);
  // Fake DNS for the outbound guard: host -> addresses (unknown names don't resolve).
  const dns = new Map<string, string[]>();
  const outbound = new FakeOutbound();
  const box = new SecretBox(TEST_SECRET_KEY);
  const notify = createNotifications({
    db,
    box,
    settings,
    environments,
    publicUrl: config.auth.pinned ? config.auth.baseUrl : null,
    dockerHost: opts.dockerHost,
    inContainer: false,
    listenPorts: [],
    resolve: async (host) => {
      const list = dns.get(host);
      if (!list) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
      return list.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    },
    ...(opts.realOutbound ? {} : { outbound }),
    ...(opts.testAllow ? { testAllow: opts.testAllow } : {}),
    now: () => new Date(clock.now),
    log: () => {},
  });
  // Agents: a short temp dir (unix socket paths are limited to ~100 characters).
  const agentsData = mkdtempSync(join(tmpdir(), "rp-ag-"));
  /** The TLS pins Rampart reports; tests set them (listen({ tls }) does). */
  const tlsState: { pins: string[] | null } = { pins: null };
  /** The client address requests without x-test-ip appear to come from (agents can't set headers). */
  const network: { clientIp: string | null } = { clientIp: null };
  const agentsWiring = createAgents({
    db,
    dataDir: agentsData,
    agentsDir: join(agentsData, "s"),
    environments,
    monitor,
    tlsPins: () => tlsState.pins,
    defaultUrl: opts.agentUrl === undefined ? "https://rampart.test:9443" : opts.agentUrl,
    ...(opts.agentRevalidateMs ? { revalidateMs: opts.agentRevalidateMs } : {}),
    now: () => new Date(clock.now),
    log: () => {},
  });
  agentsWiring.identity.ensure();
  connectScannerToAgents(scanner, agentsWiring, environments);
  connectNotificationSources(notify, { monitor, evaluator, scanner, stacks, policies, users, agents: agentsWiring.agents, authEvents });
  evaluator.connectedAgent = (envId) => agentsWiring.tunnels.connected(envId)?.containerId ?? null;
  const deps = {
    db,
    config,
    version: "test",
    auth,
    setup,
    environments,
    monitor,
    containers,
    stacks,
    images,
    volumes,
    networks,
    bulk,
    posture,
    policies,
    scanner,
    snapshots,
    dashboard,
    scanLimit: { ...(opts.scanLimit ?? { max: 1000, windowMs: 60_000 }), now: () => clock.now },
    evaluateLimit: { ...(opts.evaluateLimit ?? { max: 1000, windowMs: 10_000 }), now: () => clock.now },
    pullLimit: { max: 1000, windowMs: 60_000, now: () => clock.now },
    stackValidateLimit: { ...(opts.stackValidateLimit ?? { max: 1000, windowMs: 60_000 }), now: () => clock.now },
    sockets,
    settings,
    access,
    users,
    notices,
    authEvents,
    notifications: notify.notifications,
    agents: agentsWiring.agents,
    enrollLimit: { ...(opts.enrollLimit ?? { max: 1000, windowMs: 60_000 }), now: () => clock.now },
    agentConnectLimit: { ...(opts.agentConnectLimit ?? { max: 1000, windowMs: 60_000 }), now: () => clock.now },
    notificationTestLimit: { max: 1000, windowMs: 60_000, now: () => clock.now },
    linkLimit: { ...(opts.linkLimit ?? { max: 1000, windowMs: 60_000 }), now: () => clock.now },
    passwordLimit: { ...(opts.passwordLimit ?? { max: 1000, windowMs: 60_000 }), now: () => clock.now },
    ...(opts.execTimeouts ? { execTimeouts: opts.execTimeouts } : {}),
    wsConnectLimit: { ...(opts.wsConnectLimit ?? { max: 1000, windowMs: 60_000 }), now: () => clock.now },
    revealLimit: { max: 30, windowMs: 60_000, now: () => clock.now },
    ...(opts.auditExportCap ? { auditExportCap: opts.auditExportCap } : {}),
    testConnectionLimit: { max: 10, windowMs: 60_000, now: () => clock.now },
    auditLimiter: new UnauthenticatedAuditLimiter({ now: () => clock.now }),
    // Tests pick the "socket" IP with x-test-ip; real deployments use the socket.
    resolveClientIp: (c: { req: { header: (n: string) => string | undefined } }) =>
      c.req.header("x-test-ip") ?? network.clientIp ?? TEST_IP,
    now: () => new Date(clock.now),
    ...(opts.dockerAccess ? { dockerAccess: opts.dockerAccess } : {}),
  };

  const app = createApp(deps);

  /** A real HTTP server with WebSockets attached (sockets need a real upgrade). */
  async function listen(listenOpts: { tls?: { key: string; cert: string } } = {}) {
    const server = listenOpts.tls
      ? serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1", createServer: createHttpsServer, serverOptions: { key: listenOpts.tls.key, cert: listenOpts.tls.cert } })
      : serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    app.injectWebSocket(server);
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    return {
      ws: `ws://127.0.0.1:${port}`,
      https: `https://127.0.0.1:${port}`,
      server: server as import("node:http").Server,
      close: () =>
        new Promise<void>((resolve) => {
          void deps.sockets.closeAll();
          (server as import("node:http").Server).closeAllConnections?.();
          server.close(() => resolve());
        }),
    };
  }

  /**
   * Open a WebSocket. Resolves with the socket and collected frames, or with
   * the HTTP status the server refused the upgrade with.
   */
  function openSocket(url: string, init: { cookie?: string | undefined; origin?: string | null; ip?: string } = {}) {
    const headers: Record<string, string> = {};
    if (init.cookie) headers.cookie = init.cookie;
    if (init.ip) headers["x-test-ip"] = init.ip;
    const ws = new WebSocket(url, {
      headers,
      ...(init.origin === null ? {} : { origin: init.origin ?? ORIGIN }),
    });
    const json: any[] = [];
    const binary: Buffer[] = [];
    ws.on("message", (data, isBinary) => {
      if (isBinary) binary.push(Buffer.from(data as Buffer));
      else json.push(JSON.parse(String(data)));
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      ws.on("close", (code, reason) => resolve({ code, reason: String(reason) })),
    );
    return new Promise<
      | { status: 101; ws: WebSocket; json: any[]; binary: Buffer[]; closed: typeof closed }
      | { status: number }
    >((resolve, reject) => {
      ws.once("open", () => resolve({ status: 101, ws, json, binary, closed }));
      ws.once("unexpected-response", (_req, res) => {
        resolve({ status: res.statusCode ?? 0 });
        ws.terminate();
      });
      ws.once("error", (e) => {
        if (ws.readyState !== WebSocket.CLOSED) reject(e);
      });
    });
  }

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
        password: await (passwordHash ??= ctx.password.hash(PASSWORD)),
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
    containers,
    sampler,
    stacks,
    compose: fakeCompose,
    stacksDir,
    images,
    volumes,
    networks,
    bulk,
    evaluator,
    posture,
    policies,
    scanner,
    snapshots,
    dashboard,
    trivy,
    scanDir,
    sockets: deps.sockets,
    settings,
    access,
    users,
    notify,
    notifications: notify.notifications,
    agentsWiring,
    /** For a second scanner on the same database: Rampart after a restart. */
    scannerDeps,
    agents: agentsWiring.agents,
    tlsState,
    network,
    outbound,
    dns,
    box,
    listen,
    openSocket,
    createUser,
    request,
    login,
    auditRows,
  };
}

export type Harness = ReturnType<typeof createHarness>;
