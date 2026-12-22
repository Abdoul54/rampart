/**
 * Findings Rampart documents as expected on its own deployment. They are
 * still reported and still need an admin to accept them: this only supplies
 * the explanation, a suggested reason and, where there is a better setup, a
 * link to it.
 */

/** Label on every container that is part of Rampart (the app, its socket proxy and its agents). */
export const SELF_LABEL = "rampart.self";
/** Which part of Rampart a container is: set by each image (`app`, `socket-proxy`, `agent`). */
export const COMPONENT_LABEL = "rampart.component";

/** The recommended install (compose, with the socket proxy), in the README. */
export const COMPOSE_INSTALL_URL = "https://github.com/Abdoul54/rampart#install-with-docker-compose-recommended";

export type SelfComponent = "app" | "socket-proxy" | "agent";

export interface DocumentedException {
  /** Why the finding is expected; shown in the panel and prefilled as the acceptance reason. */
  reason: string;
  /** Where to read about the setup that doesn't have this finding. */
  link: string | null;
  /**
   * Policies don't count it as a violation (it's reported, not flagged).
   * Only the verified socket proxy's socket mount: quick-try findings stay
   * flagged, a socket mounted into Rampart is what strict exists to catch.
   */
  exempt: boolean;
}

const PROXY_SOCKET: DocumentedException = {
  reason:
    "Rampart's socket proxy is the one container that talks to Docker directly. It allows only the API sections Rampart uses, refuses the rest, runs unprivileged with a read-only filesystem, and is reachable only on Rampart's internal network.",
  link: null,
  exempt: true,
};

const AGENT_SOCKET: DocumentedException = {
  reason:
    "Rampart's agent connects this host to Rampart and is the one container here that talks to Docker. It relays only the API sections Rampart uses (in read-only mode, only reads), runs unprivileged with a read-only filesystem, listens on no port, and dials out to Rampart only.",
  link: null,
  exempt: true,
};

export const QUICK_TRY_NOTE = "Quick-try mode: fine for testing. For real servers, use the compose install.";

/**
 * Rampart started with the one-line `docker run` from the README (Docker socket
 * mounted, no limits, writable root filesystem, no no-new-privileges flag): the
 * findings that command is known to produce, each with the same note.
 * scripts/dogfood.sh runs that command and expects exactly these.
 */
export const QUICK_TRY_RULES = ["RP-C002", "RP-C009", "RP-C010", "RP-C012", "RP-C018"] as const;

/** The API's shape for an exception: its text and link, or nulls. */
export function exceptionFields(e: DocumentedException | null): { exception: string | null; exceptionLink: string | null } {
  return { exception: e?.reason ?? null, exceptionLink: e?.link ?? null };
}

/**
 * The component a container's (or compose service's) labels *claim*; null when
 * they don't claim to be Rampart's. Labels are set by whoever creates the
 * container: never grant anything on a claim alone (see verifySocketProxy).
 */
export function selfComponent(labels: Record<string, string> | null | undefined): SelfComponent | null {
  if (labels?.[SELF_LABEL] !== "true") return null;
  if (labels[COMPONENT_LABEL] === "app" || labels[COMPONENT_LABEL] === "agent") return labels[COMPONENT_LABEL];
  // Containers from images before 0.2 carry no component label: the self label was only documented on the proxy's exception.
  return "socket-proxy";
}

/**
 * The documented exception for this finding on a Rampart container, else null.
 * `component` must be *verified* by the caller, never read from labels alone:
 * "app" only for the container this process runs in, "socket-proxy" only when
 * verifySocketProxy says so, "agent" only when verifyAgent says so. `directSocket`: the subject mounts the Docker
 * socket itself (RP-C002 is among its findings), which on the app means
 * quick-try mode.
 */
export function documentedException(ruleId: string, component: SelfComponent | null, opts: { directSocket?: boolean } = {}): DocumentedException | null {
  if (component === "socket-proxy") return ruleId === "RP-C002" ? PROXY_SOCKET : null;
  if (component === "agent") return ruleId === "RP-C002" ? AGENT_SOCKET : null;
  if (component === "app" && opts.directSocket && (QUICK_TRY_RULES as readonly string[]).includes(ruleId)) {
    return { reason: QUICK_TRY_NOTE, link: COMPOSE_INSTALL_URL, exempt: false };
  }
  return null;
}

// ------------------------------------------------------------------ socket proxy

/** Where Rampart's socket proxy is published. Anything else is someone else's image. */
export const OFFICIAL_SOCKET_PROXY_REPOSITORIES = ["docker.io/lo119/rampart-socket-proxy", "ghcr.io/abdoul54/rampart-socket-proxy"] as const;

/** `lo119/x@sha256:…` → `docker.io/lo119/x`; `nginx` → `docker.io/library/nginx`. Lowercase, no tag or digest. */
export function repositoryName(ref: string): string {
  let name = ref.trim().toLowerCase().split("@")[0] ?? "";
  const slash = name.indexOf("/");
  const first = slash === -1 ? "" : name.slice(0, slash);
  const hasRegistry = first.includes(".") || first.includes(":") || first === "localhost";
  // A tag only after the last slash (a registry port has a colon too).
  const last = name.lastIndexOf("/");
  const colon = name.indexOf(":", last + 1);
  if (colon !== -1) name = name.slice(0, colon);
  if (hasRegistry) return name.startsWith("index.docker.io/") ? name.replace("index.docker.io/", "docker.io/") : name;
  return `docker.io/${slash === -1 ? `library/${name}` : name}`;
}

/**
 * The official repository digest among an image's RepoDigests, else null.
 * RepoDigests come from a registry (pull, push), not from `docker tag`, so a
 * locally built image named like the proxy has none of these.
 */
export function officialProxyDigest(repoDigests: readonly string[] | null | undefined): string | null {
  return officialDigest(repoDigests, OFFICIAL_SOCKET_PROXY_REPOSITORIES);
}

function officialDigest(repoDigests: readonly string[] | null | undefined, repositories: readonly string[]): string | null {
  for (const d of repoDigests ?? []) {
    const at = d.indexOf("@sha256:");
    if (at === -1) continue;
    if (repositories.includes(repositoryName(d))) return d;
  }
  return null;
}

/** What the API observed about a container that claims to be Rampart's socket proxy. */
export interface SocketProxyEvidence {
  labels: Record<string, string> | null | undefined;
  /** The RepoDigests of the image the container runs (`docker image inspect`). */
  repoDigests: readonly string[] | null | undefined;
  /** It publishes at least one port on the host. */
  publishesPorts: boolean;
  /** Rampart's own Docker endpoint (DOCKER_HOST) resolves to this container, on a network Rampart's container is on. */
  rampartConnectsThroughIt: boolean;
}

/**
 * Whether a container is Rampart's socket proxy, for the documented exception.
 * Every condition is needed: labels can be set by anyone, and the official
 * image can be run by anyone too (with every API section allowed and the port
 * published), so the image alone doesn't make a container the one Rampart uses.
 */
export function verifySocketProxy(e: SocketProxyEvidence): { verified: boolean; missing: string[] } {
  const missing: string[] = [];
  if (e.labels?.[SELF_LABEL] !== "true" || e.labels?.[COMPONENT_LABEL] !== "socket-proxy") missing.push(`labels ${SELF_LABEL}=true and ${COMPONENT_LABEL}=socket-proxy`);
  if (!officialProxyDigest(e.repoDigests)) missing.push(`an image pulled from ${OFFICIAL_SOCKET_PROXY_REPOSITORIES.join(" or ")}`);
  if (e.publishesPorts) missing.push("no port published on the host");
  if (!e.rampartConnectsThroughIt) missing.push("Rampart connecting to Docker through it");
  return { verified: missing.length === 0, missing };
}

// ------------------------------------------------------------------ agent

/** Where Rampart's agent is published. */
export const OFFICIAL_AGENT_REPOSITORIES = ["docker.io/lo119/rampart-agent", "ghcr.io/abdoul54/rampart-agent"] as const;

export function officialAgentDigest(repoDigests: readonly string[] | null | undefined): string | null {
  return officialDigest(repoDigests, OFFICIAL_AGENT_REPOSITORIES);
}

/** What the API observed about a container that claims to be Rampart's agent. */
export interface AgentEvidence {
  labels: Record<string, string> | null | undefined;
  repoDigests: readonly string[] | null | undefined;
  publishesPorts: boolean;
  /**
   * This container is the one the environment's connected agent says it runs
   * in. The agent proved its enrolled key on that connection, so a container
   * that merely looks like an agent (labels, even the official image) isn't it.
   */
  isConnectedAgent: boolean;
}

/** Whether a container is this environment's Rampart agent, for the documented exception. Every condition is needed. */
export function verifyAgent(e: AgentEvidence): { verified: boolean; missing: string[] } {
  const missing: string[] = [];
  if (e.labels?.[SELF_LABEL] !== "true" || e.labels?.[COMPONENT_LABEL] !== "agent") missing.push(`labels ${SELF_LABEL}=true and ${COMPONENT_LABEL}=agent`);
  if (!officialAgentDigest(e.repoDigests)) missing.push(`an image pulled from ${OFFICIAL_AGENT_REPOSITORIES.join(" or ")}`);
  if (e.publishesPorts) missing.push("no port published on the host");
  if (!e.isConnectedAgent) missing.push("being the agent connected to Rampart for this environment");
  return { verified: missing.length === 0, missing };
}
