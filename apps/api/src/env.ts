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
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  HOST: z.string().min(1).optional(),
  BULKHEAD_DATA_DIR: z.string().min(1).default("./data"),
  DATABASE_PATH: z.string().min(1).optional(),
  /** Trust the right-most X-Forwarded-For entry (exactly one reverse proxy in front). */
  TRUST_PROXY: booleanString.default(false),
  /** Where the Next.js server listens; Hono proxies every non-API path to it. */
  NEXT_INTERNAL_URL: z.url().default("http://127.0.0.1:3001"),
  /**
   * Next.js standalone server.js to run and supervise (set in the image). Unset
   * in development, where `next dev` runs on its own.
   */
  BULKHEAD_WEB_SERVER: optional(z.string().min(1)),
  /** If unset, a secret is generated once and persisted in the data dir (mode 600). */
  BETTER_AUTH_SECRET: optional(z.string().min(32, "must be at least 32 characters")),
  /** Public URL users reach Bulkhead on. Defaults to http://localhost:$PORT. */
  BETTER_AUTH_URL: optional(z.url()),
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

export interface Config {
  env: "development" | "production" | "test";
  isProduction: boolean;
  port: number;
  host: string;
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
  scanner: ScannerConfig;
  auth: {
    /** From env; undefined means "use or create the persisted secret". */
    secret: string | undefined;
    baseUrl: string;
    trustedOrigins: string[];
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
  const dataDir = resolve(env.BULKHEAD_DATA_DIR);

  return {
    env: env.NODE_ENV,
    isProduction,
    port: env.PORT,
    // Loopback in dev; the container needs to listen on all interfaces.
    host: env.HOST ?? (isProduction ? "0.0.0.0" : "127.0.0.1"),
    dataDir,
    databasePath: env.DATABASE_PATH ? resolve(env.DATABASE_PATH) : join(dataDir, "bulkhead.db"),
    trustProxy: env.TRUST_PROXY,
    nextInternalUrl: env.NEXT_INTERNAL_URL,
    webServer: env.BULKHEAD_WEB_SERVER ? resolve(env.BULKHEAD_WEB_SERVER) : null,
    dockerHost: env.DOCKER_HOST,
    dockerCli: env.DOCKER_CLI,
    stacksDir: join(dataDir, "stacks"),
    scanner: {
      trivyBin: env.TRIVY_BIN ?? null,
      concurrency: env.SCAN_CONCURRENCY,
      timeoutMs: env.SCAN_TIMEOUT_MINUTES * 60_000,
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
      baseUrl: env.BETTER_AUTH_URL ?? `http://localhost:${env.PORT}`,
      trustedOrigins: env.BETTER_AUTH_TRUSTED_ORIGINS
        ? env.BETTER_AUTH_TRUSTED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean)
        : // The dev UI runs on Next's port; production is same-origin with baseUrl.
          env.NODE_ENV === "development"
          ? DEV_TRUSTED_ORIGINS
          : [],
    },
  };
}
