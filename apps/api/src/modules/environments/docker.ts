import type { ConnectionErrorCode } from "@rampart/shared";
import Docker from "dockerode";

/** Bound for reads (ping, info, list, inspect, stats). */
export const DOCKER_TIMEOUT_MS = 5_000;
/** Bound for lifecycle actions: a graceful stop alone may take Docker's 10 s grace period. */
export const DOCKER_ACTION_TIMEOUT_MS = 30_000;

type Json = Record<string, unknown>;

/** A started exec's attached stream (hijacked HTTP connection). */
export type ExecStream = import("node:stream").Duplex;

/** The slice of a dockerode Exec Rampart uses. */
export interface DockerExec {
  start(opts: { hijack: boolean; stdin: boolean; Tty?: boolean }): Promise<ExecStream>;
  inspect(): Promise<Json>;
  resize(opts: { h: number; w: number }): Promise<unknown>;
}

export interface ExecCreateOptions {
  Cmd: string[];
  Env?: string[];
  User?: string;
  Tty: boolean;
  AttachStdin: boolean;
  AttachStdout: boolean;
  AttachStderr: boolean;
}

export interface LogsOptions {
  follow: boolean;
  stdout: boolean;
  stderr: boolean;
  tail?: number;
  since?: number | string;
  until?: number | string;
  timestamps: boolean;
}

/** The slice of a dockerode Container Rampart uses. */
export interface DockerContainer {
  inspect(): Promise<Json>;
  start(): Promise<unknown>;
  stop(opts?: { t?: number }): Promise<unknown>;
  restart(opts?: { t?: number }): Promise<unknown>;
  kill(opts?: { signal?: string }): Promise<unknown>;
  remove(opts: { force: boolean; v: boolean }): Promise<unknown>;
  stats(opts: { stream: false; "one-shot"?: boolean }): Promise<Json>;
  /** A stream when following, else the whole log as a Buffer (dockerode behaviour). */
  logs(opts: LogsOptions): Promise<NodeJS.ReadableStream | Buffer>;
  exec(opts: ExecCreateOptions): Promise<DockerExec>;
  /** GET /containers/{id}/top: `ps` on the daemon's host, limited to the container's processes. */
  top(opts: { ps_args?: string }): Promise<Json>;
}

/** Docker's prune/list filters: { dangling: ["true"] } (dockerode JSON-encodes them). */
export type DockerFilters = Record<string, string[]>;

export interface DockerImage {
  inspect(): Promise<Json>;
  /** GET /images/{id}/get: the image as a tar stream (docker save). */
  get(): Promise<NodeJS.ReadableStream>;
  history(): Promise<Json[]>;
  remove(opts: { force: boolean; noprune: boolean }): Promise<Json[]>;
}

export interface DockerVolume {
  inspect(): Promise<Json>;
  remove(opts?: { force?: boolean }): Promise<unknown>;
}

export interface DockerNetwork {
  inspect(): Promise<Json>;
  remove(): Promise<unknown>;
}

/** The slice of dockerode Rampart uses; lets tests swap in a fake. */
export interface DockerClient {
  ping(): Promise<unknown>;
  version(): Promise<Json>;
  info(): Promise<Json>;
  listContainers(opts: { all: boolean }): Promise<Json[]>;
  getContainer(id: string): DockerContainer;
  listImages(opts: { all: boolean; digests?: boolean }): Promise<Json[]>;
  getImage(id: string): DockerImage;
  /** POST /images/create: resolves with the JSON progress stream. */
  createImage(opts: { fromImage: string; tag: string; abortSignal?: AbortSignal }): Promise<NodeJS.ReadableStream>;
  pruneImages(opts: { filters: DockerFilters }): Promise<Json>;
  listVolumes(opts?: { filters?: DockerFilters }): Promise<Json>;
  getVolume(name: string): DockerVolume;
  listNetworks(opts?: { filters?: DockerFilters }): Promise<Json[]>;
  getNetwork(id: string): DockerNetwork;
  pruneNetworks(opts: { filters: DockerFilters }): Promise<Json>;
  /** GET /system/df: disk usage, including volume sizes (can be slow). */
  df(opts?: { abortSignal?: AbortSignal }): Promise<Json>;
  /** GET /events: a stream of JSON lines that stays open until aborted. */
  getEvents(opts: { filters?: DockerFilters; abortSignal?: AbortSignal }): Promise<NodeJS.ReadableStream>;
}

export type DockerClientFactory = (endpoint: string) => DockerClient;

/**
 * docker-modem lays these options over its own defaults, read from DOCKER_HOST,
 * DOCKER_CERT_PATH and DOCKER_TLS_VERIFY. Any field left out keeps the default:
 * with DOCKER_HOST=tcp://socket-proxy:2375 (compose.yml), a unix:// environment
 * (another socket on this host) would keep the proxy's host and reach the
 * proxy's Docker instead of its own. Every field that picks the destination is
 * set here.
 */
const NO_ENV_DEFAULTS = {
  socketPath: undefined,
  host: undefined,
  port: undefined,
  protocol: undefined,
  ca: undefined,
  cert: undefined,
  key: undefined,
} as const;

export function dockerodeOptions(endpoint: string): Docker.DockerOptions {
  if (endpoint.startsWith("unix://")) {
    return { ...NO_ENV_DEFAULTS, socketPath: endpoint.slice("unix://".length) };
  }
  const url = new URL(endpoint.replace(/^tcp:/, "http:"));
  // No modem-wide timeout: every call is bounded by withTimeout() with a
  // per-operation limit (a 5 s socket timeout would abort graceful stops).
  return { ...NO_ENV_DEFAULTS, protocol: "http", host: url.hostname, port: Number(url.port) };
}

export const createDockerode: DockerClientFactory = (endpoint) =>
  new Docker(dockerodeOptions(endpoint)) as unknown as DockerClient;

/** One client per environment, rebuilt when its endpoint changes. */
export class DockerClients {
  readonly #factory: DockerClientFactory;
  readonly #cache = new Map<string, { endpoint: string; client: DockerClient }>();

  constructor(factory: DockerClientFactory = createDockerode) {
    this.#factory = factory;
  }

  get(env: { id: string; endpoint: string }): DockerClient {
    const cached = this.#cache.get(env.id);
    if (cached?.endpoint === env.endpoint) return cached.client;
    const client = this.#factory(env.endpoint);
    this.#cache.set(env.id, { endpoint: env.endpoint, client });
    return client;
  }

  /** Uncached client, e.g. to test an endpoint that isn't saved. */
  ephemeral(endpoint: string): DockerClient {
    return this.#factory(endpoint);
  }

  forget(envId: string): void {
    this.#cache.delete(envId);
  }
}

export class DockerTimeoutError extends Error {
  constructor(ms: number) {
    super(`Docker did not answer within ${ms} ms`);
    this.name = "DockerTimeoutError";
  }
}

/** Hard upper bound on any Docker call, even if the socket accepts and then hangs. */
export function withTimeout<T>(promise: Promise<T>, ms = DOCKER_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DockerTimeoutError(ms)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export class NotDockerError extends Error {
  constructor() {
    super("The endpoint answered, but not like a Docker Engine");
    this.name = "NotDockerError";
  }
}

const UNREACHABLE = new Set([
  "ECONNREFUSED",
  "ENOENT",
  "ENOTSOCK",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNRESET",
  "EPIPE",
]);

/** Map a Docker/network error to a safe code; `message` is for admins only. */
export function classifyDockerError(error: unknown): { code: ConnectionErrorCode; message: string } {
  const err = error as { code?: unknown; statusCode?: unknown; message?: unknown } | undefined;
  const message = String(err?.message ?? error).slice(0, 300);
  const code = typeof err?.code === "string" ? err.code : undefined;
  const status = typeof err?.statusCode === "number" ? err.statusCode : undefined;
  // An agent environment's local endpoint answers for the tunnel itself (packages/tunnel).
  const tunnel = (error as { json?: { tunnel?: unknown } } | undefined)?.json?.tunnel;

  if (tunnel === "offline") return { code: "agent_offline", message };
  if (error instanceof DockerTimeoutError || code === "ETIMEDOUT" || /timeout/i.test(message)) {
    return { code: "timeout", message };
  }
  if (code === "EACCES" || code === "EPERM") return { code: "permission_denied", message };
  // A socket proxy answers 403 for API sections it doesn't allow.
  if (status === 401 || status === 403) return { code: "permission_denied", message };
  if (code && UNREACHABLE.has(code)) return { code: "unreachable", message };
  if (error instanceof NotDockerError || status !== undefined) return { code: "not_docker", message };
  return { code: "unknown", message };
}
