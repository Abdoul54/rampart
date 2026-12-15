/**
 * Which Docker API requests the agent relays. Pure: no I/O, so both sides
 * (and the tests) can ask the same question.
 *
 * - `full`: the same sections as Rampart's socket proxy (compose.yml:
 *   CONTAINERS, IMAGES, NETWORKS, VOLUMES, INFO, VERSION, EVENTS, SYSTEM,
 *   DISTRIBUTION, EXEC, POST, plus _ping), any method. Never build, swarm,
 *   secrets, configs, plugins, auth, nodes, services, tasks, session, grpc
 *   or commit.
 * - `read-only`: GET/HEAD on the routes Rampart reads (list, inspect, logs,
 *   events, stats, processes, disk usage, image export), and nothing that
 *   upgrades the connection (attach, exec). Everything else is refused, even
 *   if Rampart asks.
 *
 * Paths are matched after percent-decoding, segment by segment, and any path
 * that a router could read differently (`..`, `.`, empty segments, control
 * characters, backslashes) is refused before matching.
 */

export const AGENT_MODES = ["full", "read-only"] as const;
export type AgentMode = (typeof AGENT_MODES)[number];

/** Docker API sections relayed in full mode (the socket proxy's `=1` sections). */
export const FULL_MODE_SECTIONS = [
  "_ping",
  "containers",
  "images",
  "networks",
  "volumes",
  "info",
  "version",
  "events",
  "system",
  "distribution",
  "exec",
] as const;

/** Refused in every mode; listed so the reason names them. */
export const NEVER_SECTIONS = [
  "build",
  "swarm",
  "secrets",
  "configs",
  "plugins",
  "auth",
  "nodes",
  "services",
  "tasks",
  "session",
  "grpc",
  "commit",
] as const;

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE"]);
const READ_METHODS = new Set(["GET", "HEAD"]);

/**
 * GET/HEAD routes allowed in read-only mode, on the path without its /vX.Y
 * prefix. Ids and names are one segment ([^/]+), except image names, which
 * contain slashes (registry:5000/org/name:tag).
 */
const READ_ONLY_ROUTES: readonly RegExp[] = [
  /^\/_ping$/,
  /^\/version$/,
  /^\/info$/,
  /^\/events$/,
  /^\/system\/df$/,
  /^\/containers\/json$/,
  /^\/containers\/[^/]+\/json$/,
  /^\/containers\/[^/]+\/logs$/,
  /^\/containers\/[^/]+\/stats$/,
  /^\/containers\/[^/]+\/top$/,
  /^\/images\/json$/,
  /^\/images\/get$/,
  /^\/images\/.+\/json$/,
  /^\/images\/.+\/history$/,
  /^\/images\/.+\/get$/,
  /^\/networks$/,
  /^\/networks\/[^/]+$/,
  /^\/volumes$/,
  /^\/volumes\/[^/]+$/,
];

export const READ_ONLY_REASON = "the agent is read-only";

export interface RequestFacts {
  method: string;
  /** The request target as sent: path plus optional query string. */
  target: string;
  /** The request asks to take over the connection (Upgrade header: exec, attach). */
  upgrade: boolean;
}

export type Decision =
  | {
      allowed: true;
      /** First path segment after the version prefix ("containers"). */
      section: string;
      /** Changes something or takes over the connection: the agent logs it. */
      write: boolean;
      /** The decoded path, without query string. */
      path: string;
    }
  | {
      allowed: false;
      reason: string;
      path: string | null;
      /** Refused only because the agent is read-only: full mode would relay it. */
      readOnly?: true;
    };

const VERSION_PREFIX = /^\/v\d+(?:\.\d+)?(?=\/)/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** The decoded path, or null when it isn't one plain, unambiguous path. */
export function normalizePath(target: string): string | null {
  if (!target.startsWith("/")) return null;
  const raw = target.split("?", 1)[0] ?? "";
  if (raw.includes("#")) return null;
  const segments = raw.slice(1).split("/");
  const decoded: string[] = [];
  for (const [i, segment] of segments.entries()) {
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return null;
    }
    // A trailing slash is the only empty segment allowed.
    if (value === "" && i !== segments.length - 1) return null;
    if (value === "." || value === "..") return null;
    if (value.includes("/") || value.includes("\\") || CONTROL.test(value)) return null;
    decoded.push(value);
  }
  const path = `/${decoded.join("/")}`;
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

export function checkRequest(facts: RequestFacts, mode: AgentMode): Decision {
  const method = facts.method.toUpperCase();
  const path = normalizePath(facts.target);
  if (path === null) return { allowed: false, reason: "malformed path", path: null };
  if (!METHODS.has(method)) return { allowed: false, reason: `method ${method} not allowed`, path };

  const route = path.replace(VERSION_PREFIX, "") || "/";
  const section = route.split("/")[1] ?? "";
  if ((NEVER_SECTIONS as readonly string[]).includes(section)) {
    return { allowed: false, reason: `/${section} is never relayed`, path };
  }
  if (!(FULL_MODE_SECTIONS as readonly string[]).includes(section)) {
    return { allowed: false, reason: `/${section} is not relayed`, path };
  }
  const write = !READ_METHODS.has(method) || facts.upgrade;

  if (mode === "read-only") {
    if (write || !READ_ONLY_ROUTES.some((re) => re.test(route))) {
      return { allowed: false, reason: READ_ONLY_REASON, path, readOnly: true };
    }
  }
  return { allowed: true, section, write, path };
}

export function isAgentMode(value: unknown): value is AgentMode {
  return typeof value === "string" && (AGENT_MODES as readonly string[]).includes(value);
}
