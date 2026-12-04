/**
 * Findings Rampart documents as expected on its own deployment. They are
 * still reported and still need an admin to accept them: this only supplies
 * the explanation, a suggested reason and, where there is a better setup, a
 * link to it.
 */

/** Label on every container that is part of Rampart (the app and its socket proxy). */
export const SELF_LABEL = "rampart.self";
/** Which part of Rampart a container is: set by each image (`app`, `socket-proxy`). */
export const COMPONENT_LABEL = "rampart.component";

/** The recommended install (compose, with the socket proxy), in the README. */
export const COMPOSE_INSTALL_URL = "https://github.com/Abdoul54/rampart#install-with-docker-compose-recommended";

export type SelfComponent = "app" | "socket-proxy";

export interface DocumentedException {
  /** Why the finding is expected; shown in the panel and prefilled as the acceptance reason. */
  reason: string;
  /** Where to read about the setup that doesn't have this finding. */
  link: string | null;
}

const PROXY_SOCKET: DocumentedException = {
  reason:
    "Rampart's socket proxy is the one container that talks to Docker directly. It allows only the API sections Rampart uses, refuses the rest, runs unprivileged with a read-only filesystem, and is reachable only on Rampart's internal network.",
  link: null,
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

/** Rampart's component from a container's (or compose service's) labels; null when it isn't Rampart's. */
export function selfComponent(labels: Record<string, string> | null | undefined): SelfComponent | null {
  if (labels?.[SELF_LABEL] !== "true") return null;
  // Containers from images before 0.2 carry no component label: the self label was only documented on the proxy's exception.
  return labels[COMPONENT_LABEL] === "app" ? "app" : "socket-proxy";
}

/**
 * The documented exception for this finding on a Rampart container, else null.
 * `directSocket`: the subject mounts the Docker socket itself (RP-C002 is among
 * its findings), which on the app means quick-try mode.
 */
export function documentedException(
  ruleId: string,
  labels: Record<string, string> | null | undefined,
  opts: { directSocket?: boolean } = {},
): DocumentedException | null {
  const component = selfComponent(labels);
  if (component === "socket-proxy") return ruleId === "RP-C002" ? PROXY_SOCKET : null;
  if (component === "app" && opts.directSocket && (QUICK_TRY_RULES as readonly string[]).includes(ruleId)) {
    return { reason: QUICK_TRY_NOTE, link: COMPOSE_INSTALL_URL };
  }
  return null;
}
