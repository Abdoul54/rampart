import { lstatSync, mkdirSync, readlinkSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import pkg from "../package.json" with { type: "json" };
import { COMPOSE_INSTALL_URL } from "@rampart/policy";
import { createApp } from "./app.ts";
import { bootstrap } from "./bootstrap.ts";
import { detectSelfContainerId } from "./lib/self-container.ts";
import { SetupService } from "./modules/auth/service.ts";
import { ContainerService } from "./modules/containers/service.ts";
import { StatsSampler } from "./modules/containers/stats.ts";
import { DockerClients } from "./modules/environments/docker.ts";
import { HealthMonitor } from "./modules/environments/health.ts";
import { EnvironmentService } from "./modules/environments/service.ts";
import { reapOrphanedExecSessions } from "./modules/exec/reaper.ts";
import { SocketRegistry } from "./lib/ws/registry.ts";
import { CliComposeRunner } from "./modules/stacks/compose.ts";
import { StackJobs } from "./modules/stacks/jobs.ts";
import { recordInterruptedJobs, StackService } from "./modules/stacks/service.ts";
import { PostureEvaluator } from "./modules/posture/evaluator.ts";
import { PostureService } from "./modules/posture/service.ts";
import { PolicyService } from "./modules/policies/service.ts";
import { JobRunner } from "./lib/jobs.ts";
import { ImageService, recordInterruptedPulls } from "./modules/images/service.ts";
import { NetworkService } from "./modules/networks/service.ts";
import { VolumeService } from "./modules/volumes/service.ts";
import { BulkService, recordInterruptedBulk } from "./modules/bulk/service.ts";
import { ScannerService } from "./modules/scanner/service.ts";
import { connectScannerToAgents } from "./modules/scanner/wire.ts";
import { createDashboard } from "./modules/dashboard/wire.ts";
import { createUserManagement } from "./modules/users/wire.ts";
import { connectNotificationSources, createNotifications } from "./modules/notifications/wire.ts";
import { defaultTrivyBin, Trivy } from "./modules/scanner/trivy.ts";
import { createShutdown } from "./lib/shutdown.ts";
import { ChildSupervisor, httpReady } from "./lib/supervisor.ts";
import { detectPublicAddress, setupBanner } from "./lib/public-address.ts";
import { describeTls, resolveTls, type TlsCredentials, TlsConfigError, watchTls } from "./lib/tls.ts";
import { createAgents } from "./modules/agents/wire.ts";

const { config, db, auth, authEvents, secretBox, schema } = bootstrap();
console.log(
  `[db] schema ${schema.tag ?? "(empty)"} (${schema.applied} of ${schema.total} migrations${schema.appliedNow ? `, ${schema.appliedNow} applied now` : ""})`,
);

const setup = new SetupService({ db, auth });
const clients = new DockerClients();
const monitor = new HealthMonitor({ db, clients });
const environments = new EnvironmentService({ db, monitor, clients });
const policies = new PolicyService({ db, environments });
const selfContainerId = detectSelfContainerId();
const containers = new ContainerService({
  environments,
  clients,
  sampler: new StatsSampler(),
  selfContainerId,
});
const images = new ImageService({ db, environments, clients, jobs: new JobRunner<"pull">(), selfContainerId });
const volumes = new VolumeService({ environments, clients, selfContainerId });
const networks = new NetworkService({ environments, clients, selfContainerId });

const stacks = new StackService({
  db,
  environments,
  containers,
  clients,
  runner: new CliComposeRunner(config.dockerCli),
  jobs: new StackJobs(),
  stacksDir: config.stacksDir,
  policies,
});

// First run only: while no admin exists, add "local" if Docker is reachable.
if (setup.needsSetup()) await environments.detectLocal(config.dockerHost);

// Where browsers reach us: for the setup link and a generated certificate's names.
const localEndpoint = EnvironmentService.suggestedEndpoint(config.dockerHost);
const publicAddress = await detectPublicAddress({
  pinnedUrl: config.auth.pinned ? config.auth.baseUrl : null,
  listeners: config.listeners,
  selfContainerId,
  docker: localEndpoint ? clients.ephemeral(localEndpoint) : null,
  hostname: hostname(),
});

// HTTPS (on by default in production): the admin's certificate, else a self-signed one in <data>/certs.
const tlsOptions = { ...config.tls, names: publicAddress.names };
let tls: TlsCredentials | null = null;
if (config.listeners.some((l) => l.tls)) {
  try {
    tls = resolveTls(tlsOptions);
  } catch (error) {
    if (!(error instanceof TlsConfigError)) throw error;
    console.error(`[tls] ${error.message}`);
    process.exit(1);
  }
  console.log(`[tls] serving ${describeTls(tls)}`);
}

// Agent environments: Rampart's identity key, and one local endpoint per agent (<data>/agents/<id>.sock).
const agentsWiring = createAgents({
  db,
  dataDir: config.dataDir,
  agentsDir: config.agentsDir,
  environments,
  monitor,
  // The key agents pin: the certificate served now (a renewed self-signed one keeps its key).
  tlsPins: () => (tls ? [tls.spkiPin] : null),
  // BETTER_AUTH_URL, when it is an https address (agents only speak TLS).
  defaultUrl: config.auth.pinned && config.auth.baseUrl.startsWith("https:") ? new URL(config.auth.baseUrl).origin : null,
});
try {
  await agentsWiring.start();
} catch (error) {
  console.error(`[agents] ${(error as Error).message}`);
  process.exit(1);
}
const { agents } = agentsWiring;

const setupToken = setup.start();
if (setupToken) {
  // Intentionally printed: whoever can read the server logs is trusted to
  // claim the instance. Changes every restart, dies once the admin exists.
  console.log(setupBanner(publicAddress, setupToken, { selfSigned: tls?.source === "self-signed" }).join("\n"));
}

const evaluator = new PostureEvaluator({ db, environments, clients, selfContainerId });
const posture = new PostureService({ db, environments, clients, evaluator });
// An agent environment's own agent gets the verified socket exception (it reported its container on connect).
evaluator.connectedAgent = (envId) => agents.tunnels.connected(envId)?.containerId ?? null;

const scanner = new ScannerService({
  db,
  environments,
  clients,
  config: config.scanner,
  trivy: new Trivy({
    bin: config.scanner.trivyBin ?? defaultTrivyBin(),
    cacheDir: config.scanner.cacheDir,
    offlineScan: config.scanner.offlineScan,
    dbRepository: config.scanner.dbRepository,
    javaDbRepository: config.scanner.javaDbRepository,
    timeoutMs: config.scanner.timeoutMs,
  }),
});
// Scan results feed the image rules (RP-I…); a finished scan or an acceptance re-evaluates.
connectScannerToAgents(scanner, agentsWiring, environments);
evaluator.imageFacts = (envId, items) => scanner.imageFacts(envId, items);
stacks.imageFacts = (envId, items) => scanner.imageFacts(envId, items, { markSeen: false });
posture.policyFor = (envId, project) => policies.policyForProject(envId, project);
scanner.onFindingsChanged = (envIds) => {
  for (const id of envIds) evaluator.schedule(id);
};
images.onPulled = (envId, imageId, ref, actor) => scanner.onPulled(envId, imageId, ref, actor);

const sockets = new SocketRegistry({ db });
// Open pages refetch at once when containers change (overview counts, lists), whoever changed them.
evaluator.onContainersChanged = (envId) => sockets.notify({ type: "containers", envId }, "containers:read");
// …and the Activity island sees a deploy or a pull the moment it starts, whoever started it.
stacks.jobs.onChange = (envId) => sockets.notify({ type: "jobs", envId }, "stacks:read");
images.jobs.onChange = (envId) => sockets.notify({ type: "jobs", envId }, "images:pull");
const { settings, access, users, notices } = createUserManagement({ db, auth, authEvents, sockets });
users.startSweeper();

// Bulk actions check the user's permission again before each item.
const bulk = new BulkService({ db, environments, containers, images, volumes, networks, access });
bulk.jobs.onChange = (envId) => sockets.notify({ type: "jobs", envId }, "containers:read");

// Daily posture snapshots (written after the first evaluation of each UTC day), fleet, what changed, checklist.
const { snapshots, dashboard } = createDashboard({ db, environments, posture, evaluator, scanner, notices });

// Notifications: channels, the outbound (SSRF) guard, and every event source.
const notify = createNotifications({
  db,
  box: secretBox,
  settings,
  environments,
  publicUrl: config.auth.pinned ? config.auth.baseUrl : null,
  dockerHost: config.dockerHost,
  inContainer: selfContainerId !== null,
  listenPorts: config.listeners.map((l) => l.port),
});
connectNotificationSources(notify, { monitor, evaluator, scanner, stacks, policies, users, agents, authEvents });
// In the image, this process runs the Next.js UI server and keeps it running
// (CLAUDE.md rule 8). In development `next dev` runs on its own.
const nextUrl = new URL(config.nextInternalUrl);
if (config.webServer) prepareNextCache(dirname(config.webServer));
const ui = config.webServer
  ? new ChildSupervisor({
      name: "web",
      command: process.execPath,
      args: [config.webServer],
      cwd: dirname(config.webServer),
      // Only what Next needs: never the API's own environment (secrets).
      env: {
        NODE_ENV: "production",
        PORT: nextUrl.port || "3001",
        HOSTNAME: nextUrl.hostname,
        API_INTERNAL_URL: `http://127.0.0.1:${config.port}`,
        NEXT_TELEMETRY_DISABLED: "1",
        HOME: process.env.HOME ?? "/tmp",
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        ...(process.env.TZ ? { TZ: process.env.TZ } : {}),
      },
      ready: httpReady(new URL("/login", nextUrl).toString()),
    })
  : null;

// Quick-try mode: running in a container and talking to Docker over a unix socket (mounted), not a socket proxy.
const dockerAccess = selfContainerId && localEndpoint.startsWith("unix://") ? "direct-socket" : "proxy";
if (dockerAccess === "direct-socket") {
  console.log(`[api] Quick-try mode: the Docker socket is mounted into this container. Fine for testing; for real servers use the compose install with the socket proxy: ${COMPOSE_INSTALL_URL}`);
}
const app = createApp({ db, config, version: pkg.version, dockerAccess, auth, authEvents, notifications: notify.notifications, agents, setup, environments, monitor, containers, stacks, images, volumes, networks, bulk, posture, policies, scanner, snapshots, dashboard, sockets, settings, access, users, notices, ui });
monitor.start();
sockets.start();
notify.notifications.start();
notify.auditWatch.start();
// Findings: every 5 minutes and on container events, per online environment.
evaluator.start();
// Trivy DB updates, the initial scan of unscanned in-use images, image events, the daily sweep.
void scanner.start();

// The internal listener (Next, the healthcheck; loopback in production) starts the UI once it listens.
const servers = config.listeners.map((listener) => {
  const scheme = listener.tls ? "https" : "http";
  const onListen = (info: { address: string; port: number }) => {
    const where = `${scheme}://${info.address.includes(":") ? `[${info.address}]` : info.address}:${info.port}`;
    console.log(`[api] Rampart ${pkg.version} listening on ${where}${listener.name === "internal" && config.isProduction && listener.host === "127.0.0.1" ? " (internal: the UI server and the healthcheck)" : ""}`);
    if (listener.name === "internal") ui?.start();
  };
  const server =
    listener.tls && tls
      ? serve({ fetch: app.fetch, port: listener.port, hostname: listener.host, createServer: createHttpsServer, serverOptions: { key: tls.key, cert: tls.cert } }, onListen)
      : serve({ fetch: app.fetch, port: listener.port, hostname: listener.host }, onListen);
  app.injectWebSocket(server);
  return { listener, server };
});
// A certificate dropped into <data>/certs (or replaced), or a self-signed one due for renewal: no restart needed.
const stopTlsWatch = tls
  ? watchTls(
      tlsOptions,
      tls,
      (creds) => {
        for (const { listener, server } of servers) if (listener.tls) (server as unknown as HttpsServer).setSecureContext({ key: creds.key, cert: creds.cert });
        const keyChanged = tls?.spkiPin !== creds.spkiPin;
        tls = creds;
        // A new TLS key: connected agents get the new pin, signed by Rampart's identity.
        if (keyChanged) void agents.pushPins();
      },
      (line) => console.log(line),
    )
  : () => {};

// Shells left by a previous process (crash, restart): kill them, close their audit trail.
void reapOrphanedExecSessions({ db, environments, clients });
// Compose jobs, pulls and bulk actions cut short by a crash or restart: close their audit trail (and the jobs' saved output).
recordInterruptedJobs(db);
recordInterruptedPulls(db);
recordInterruptedBulk(db);

const shutdown = createShutdown({
  servers: servers.map(({ server }) => server as import("node:http").Server),
  stopBackground: async () => {
    stopTlsWatch();
    monitor.stop();
    await agents.tunnels.stop();
    sockets.stop();
    users.stopSweeper();
    notify.auditWatch.stop();
    await Promise.all([evaluator.stop(), notify.notifications.stop(2_000)]);
  },
  sockets,
  scanner,
  jobs: [stacks.jobs, images.jobs, bulk.jobs],
  ui,
  db,
  exit: (code) => process.exit(code),
});

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

/**
 * The image's root filesystem is read-only, so Next's .next/cache is a link into
 * /tmp (a tmpfs, empty on every start). Create its target before Next writes to it.
 */
function prepareNextCache(webDir: string): void {
  const cache = join(webDir, ".next", "cache");
  try {
    if (!lstatSync(cache).isSymbolicLink()) return;
    mkdirSync(resolve(dirname(cache), readlinkSync(cache)), { recursive: true, mode: 0o700 });
  } catch {
    // No cache folder (or not a link): Next creates it itself.
  }
}
