import { join, resolve } from "node:path";
import { z } from "zod";

const booleanString = z
  .enum(["true", "false", "1", "0"])
  .transform((value) => value === "true" || value === "1");

/** Treat `FOO=` (empty) in .env files as unset. */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema.optional());

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  /**
   * The API's plain-HTTP port. In production it listens on loopback only: Next
   * and the healthcheck use it (127.0.0.1:3000). In development it is the API.
   */
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  /** Interface for the public listeners (HTTPS, and plain HTTP if enabled). */
  HOST: z.string().min(1).optional(),
  /** Public HTTPS port. Default 9443 in production; 0 turns it off (development default). */
  RAMPART_HTTPS_PORT: optional(z.coerce.number().int().min(0).max(65_535)),
  /** Public plain-HTTP port, for a TLS-terminating reverse proxy in front (with TRUST_PROXY). Off by default. */
  RAMPART_HTTP_PORT: optional(z.coerce.number().int().min(1).max(65_535)),
  /** Your certificate and key (PEM paths, both or neither). Else <data>/certs/cert.pem + key.pem, else a self-signed one. */
  RAMPART_TLS_CERT: optional(z.string().min(1)),
  RAMPART_TLS_KEY: optional(z.string().min(1)),
  RAMPART_DATA_DIR: z.string().min(1).default("./data"),
  DATABASE_PATH: z.string().min(1).optional(),
  /** Trust the right-most X-Forwarded-For entry (exactly one reverse proxy in front). */
  TRUST_PROXY: booleanString.default(false),
  /** Where the Next.js server listens; Hono proxies every non-API path to it. */
  NEXT_INTERNAL_URL: z.url().default("http://127.0.0.1:3001"),
  /**
   * Next.js standalone server.js to run and supervise (set in the image). Unset
   * in development, where `next dev` runs on its own.
   */
  RAMPART_WEB_SERVER: optional(z.string().min(1)),
  /** If unset, a secret is generated once and persisted in the data dir (mode 600). */
  BETTER_AUTH_SECRET: optional(z.string().min(32, "must be at least 32 characters")),
  /**
   * Public URL users reach Rampart on. Optional: unset, Rampart accepts requests
   * from whatever address it is reached on (same-origin checks), so it works on
   * an IP, a hostname or localhost without configuration. Set, only that origin
   * (and BETTER_AUTH_TRUSTED_ORIGINS) is accepted.
   */
  BETTER_AUTH_URL: optional(z.url()),
  /**
   * Key for secrets stored in the database (notification channel URLs, tokens,
   * passwords). If unset, one is generated once in <data>/secret-key (mode 600).
   */
  RAMPART_SECRET_KEY: optional(z.string().min(32, "must be at least 32 characters")),
  /** Comma-separated extra origins allowed to call the auth API (CSRF/origin check). */
  BETTER_AUTH_TRUSTED_ORIGINS: optional(z.string()),
  /** Docker endpoint for first-run detection (e.g. tcp://socket-proxy:2375). */
  DOCKER_HOST: optional(z.string().max(512)),
  /** The docker CLI used to run `docker compose` for stacks (needs the compose plugin). */
  DOCKER_CLI: z.string().min(1).default("docker"),
  /** Trivy binary. Default: the pinned dev install (.tools/trivy/<version>/trivy), else `trivy` on PATH. */
  TRIVY_BIN: optional(z.string().min(1)),
  /** Image scans running at once. */
  SCAN_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
  SCAN_TIMEOUT_MINUTES: z.coerce.number().int().min(1).max(120).default(10),
  /** Largest image scanned on an agent's host (exported over its tunnel), in MiB. */
  SCAN_AGENT_MAX_MB: z.coerce.number().int().min(64).max(65_536).default(2048),
  /** No API requests during scans (e.g. Maven Central lookups for jars). */
  TRIVY_OFFLINE_SCAN: booleanString.default(true),
  /** Air-gapped: never download the vulnerability DBs; put them in <data>/trivy/db yourself. */
  TRIVY_SKIP_DB_UPDATE: booleanString.default(false),
  /** OCI mirror(s) of trivy-db / trivy-java-db, comma-separated. */
  TRIVY_DB_REPOSITORY: optional(z.string().max(1000)),
  TRIVY_JAVA_DB_REPOSITORY: optional(z.string().max(1000)),
  /** How often to refresh the vulnerability DB. */
  TRIVY_DB_UPDATE_HOURS: z.coerce.number().min(1).max(168).default(6),
});

const DEV_TRUSTED_ORIGINS = ["http://localhost:3001", "http://127.0.0.1:3001"];

export interface ScannerConfig {
  /** null: the pinned dev install if present, else `trivy` on PATH. */
  trivyBin: string | null;
  concurrency: number;
  /** Largest image scanned on an agent's host: its export crosses the tunnel. */
  agentExportMaxBytes: number;
  timeoutMs: number;
  offlineScan: boolean;
  skipDbUpdate: boolean;
  dbRepository: string | null;
  javaDbRepository: string | null;
  dbUpdateIntervalMs: number;
  /** Trivy's DBs: <dataDir>/trivy. */
  cacheDir: string;
  /** Image exports while scanning: <dataDir>/tmp/scan-*. Not /tmp, which is a RAM tmpfs in compose.yml. */
  tmpDir: string;
}

export interface Listener {
  name: "internal" | "https" | "http";
  host: string;
  port: number;
  tls: boolean;
}

export interface Config {
  env: "development" | "production" | "test";
  isProduction: boolean;
  /** The API's plain-HTTP port for Next and the healthcheck (loopback in production). */
  port: number;
  /** Interface of the public listeners. */
  host: string;
  /** Every listener, the internal one first. */
  listeners: Listener[];
  tls: {
    /** <dataDir>/certs */
    certsDir: string;
    certFile: string | null;
    keyFile: string | null;
  };
  dataDir: string;
  databasePath: string;
  trustProxy: boolean;
  nextInternalUrl: string;
  /** Next.js standalone server.js this process supervises; null when Next runs on its own. */
  webServer: string | null;
  dockerHost: string | undefined;
  /** docker CLI binary, for compose (stacks). */
  dockerCli: string;
  /** Working folders for stacks: <dataDir>/stacks/<id>. */
  stacksDir: string;
  /** Agent environments' local Docker endpoints: <dataDir>/agents/<id>.sock (unix sockets, mode 600). */
  agentsDir: string;
  /** RAMPART_SECRET_KEY; undefined means "use or create <data>/secret-key". */
  secretKey: string | undefined;
  scanner: ScannerConfig;
  auth: {
    /** From env; undefined means "use or create the persisted secret". */
    secret: string | undefined;
    /** BETTER_AUTH_URL, else a placeholder on the first public listener (URLs Better Auth builds; none are user-facing). */
    baseUrl: string;
    /** BETTER_AUTH_URL was set: only it (and trustedOrigins) may call in. */
    pinned: boolean;
    /** Not pinned: a request's own origin is trusted (same-origin), so no URL needs configuring. */
    sameOrigin: boolean;
    trustedOrigins: string[];
    /** Secure (__Secure-) session cookies: production, unless BETTER_AUTH_URL is plain http. */
    secureCookies: boolean;
  };
}

/** Parse and validate process env once at startup. Fails fast with readable errors. */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    // Zod 4 issues never include the input value, so secrets cannot leak here.
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const env = parsed.data;
  const isProduction = env.NODE_ENV === "production";
  const dataDir = resolve(env.RAMPART_DATA_DIR);
  // Loopback in dev; the container needs to listen on all interfaces.
  const host = env.HOST ?? (isProduction ? "0.0.0.0" : "127.0.0.1");
  const httpsPort = env.RAMPART_HTTPS_PORT ?? (isProduction ? 9443 : 0);
  const httpPort = env.RAMPART_HTTP_PORT ?? null;
  if (httpsPort !== 0 && (httpsPort === env.PORT || httpsPort === httpPort)) {
    throw new Error("Invalid environment configuration:\nRAMPART_HTTPS_PORT must differ from PORT and RAMPART_HTTP_PORT");
  }
  if (isProduction && httpsPort === 0 && httpPort === null) {
    throw new Error("Invalid environment configuration:\nRAMPART_HTTPS_PORT=0 turns HTTPS off: set RAMPART_HTTP_PORT, or Rampart is unreachable");
  }
  const listeners: Listener[] = [];
  if (!isProduction) listeners.push({ name: "internal", host, port: env.PORT, tls: false });
  // Production: the internal port stays on loopback, unless it is also the public HTTP port.
  else if (httpPort === env.PORT) listeners.push({ name: "internal", host, port: env.PORT, tls: false });
  else listeners.push({ name: "internal", host: "127.0.0.1", port: env.PORT, tls: false });
  if (httpsPort !== 0) listeners.push({ name: "https", host, port: httpsPort, tls: true });
  if (httpPort !== null && httpPort !== env.PORT) listeners.push({ name: "http", host, port: httpPort, tls: false });
  const firstPublic = listeners.find((l) => l.name !== "internal") ?? listeners[0];
  const placeholder = `${firstPublic?.tls ? "https" : "http"}://localhost:${firstPublic?.port ?? env.PORT}`;

  return {
    env: env.NODE_ENV,
    isProduction,
    port: env.PORT,
    host,
    listeners,
    tls: { certsDir: join(dataDir, "certs"), certFile: env.RAMPART_TLS_CERT ?? null, keyFile: env.RAMPART_TLS_KEY ?? null },
    dataDir,
    databasePath: env.DATABASE_PATH ? resolve(env.DATABASE_PATH) : join(dataDir, "rampart.db"),
    trustProxy: env.TRUST_PROXY,
    nextInternalUrl: env.NEXT_INTERNAL_URL,
    webServer: env.RAMPART_WEB_SERVER ? resolve(env.RAMPART_WEB_SERVER) : null,
    dockerHost: env.DOCKER_HOST,
    dockerCli: env.DOCKER_CLI,
    stacksDir: join(dataDir, "stacks"),
    agentsDir: join(dataDir, "agents"),
    secretKey: env.RAMPART_SECRET_KEY,
    scanner: {
      trivyBin: env.TRIVY_BIN ?? null,
      concurrency: env.SCAN_CONCURRENCY,
      timeoutMs: env.SCAN_TIMEOUT_MINUTES * 60_000,
      agentExportMaxBytes: env.SCAN_AGENT_MAX_MB * 1024 * 1024,
      offlineScan: env.TRIVY_OFFLINE_SCAN,
      skipDbUpdate: env.TRIVY_SKIP_DB_UPDATE,
      dbRepository: env.TRIVY_DB_REPOSITORY ?? null,
      javaDbRepository: env.TRIVY_JAVA_DB_REPOSITORY ?? null,
      dbUpdateIntervalMs: env.TRIVY_DB_UPDATE_HOURS * 3_600_000,
      cacheDir: join(dataDir, "trivy"),
      tmpDir: join(dataDir, "tmp"),
    },
    auth: {
      secret: env.BETTER_AUTH_SECRET,
      baseUrl: env.BETTER_AUTH_URL ?? placeholder,
      pinned: env.BETTER_AUTH_URL !== undefined,
      sameOrigin: env.BETTER_AUTH_URL === undefined,
      secureCookies: isProduction && !env.BETTER_AUTH_URL?.startsWith("http://"),
      trustedOrigins: env.BETTER_AUTH_TRUSTED_ORIGINS
        ? env.BETTER_AUTH_TRUSTED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean)
        : // The dev UI runs on Next's port; production is same-origin with baseUrl.
          env.NODE_ENV === "development"
          ? DEV_TRUSTED_ORIGINS
          : [],
    },
  };
}
