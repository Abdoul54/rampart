import { type AgentEvidence, selfComponent, type SocketProxyEvidence, verifyAgent, verifySocketProxy } from "@rampart/policy";
import type { DockerClient } from "../environments/docker.ts";
import { withTimeout } from "../environments/docker.ts";

/**
 * Which containers are Rampart's verified socket proxy, for the documented
 * exception (RP-C002, exempt from policies). Labels only nominate candidates;
 * verifySocketProxy decides from what Docker says:
 * - the image's RepoDigests name an official repository (`docker tag` can't add those);
 * - it publishes no host port;
 * - Rampart's own endpoint (tcp://<host>:<port>) is this container: <host> is
 *   one of its DNS names on a network Rampart's own container is attached to.
 */

export interface NetworkedInspect {
  Id: string;
  Name: string;
  Image?: string | null;
  Config: { Labels?: Record<string, string> | null };
  HostConfig: {
    PortBindings?: Record<string, { HostIp?: string | null; HostPort?: string | null }[] | null> | null;
    PublishAllPorts?: boolean | null;
  };
  NetworkSettings?: {
    Networks?: Record<string, { NetworkID?: string | null; Aliases?: string[] | null; DNSNames?: string[] | null } | null> | null;
  } | null;
}

/** RepoDigests of the candidates' images (empty when an image can't be inspected). */
async function repoDigests(client: DockerClient, candidates: readonly NetworkedInspect[]): Promise<Map<string, string[]>> {
  const digests = new Map<string, string[]>();
  await Promise.all(
    [...new Set(candidates.map((c) => c.Image).filter((i): i is string => !!i))].map(async (imageId) => {
      try {
        const image = (await withTimeout(client.getImage(imageId).inspect())) as { RepoDigests?: string[] | null };
        digests.set(imageId, image.RepoDigests ?? []);
      } catch {
        digests.set(imageId, []);
      }
    }),
  );
  return digests;
}

/**
 * Ids of the verified Rampart agents among `containers` (at most one: the
 * container the environment's connected agent says it runs in), and why
 * each other candidate isn't one.
 */
export async function verifiedAgents(input: {
  client: DockerClient;
  /** The container id the connected agent reported; null when no agent is connected. */
  connectedAgent: string | null;
  containers: readonly NetworkedInspect[];
}): Promise<{ verified: Set<string>; rejected: Map<string, string[]> }> {
  const verified = new Set<string>();
  const rejected = new Map<string, string[]>();
  const candidates = input.containers.filter((c) => selfComponent(c.Config.Labels) === "agent");
  if (!candidates.length) return { verified, rejected };
  const digests = await repoDigests(input.client, candidates);
  for (const c of candidates) {
    const evidence: AgentEvidence = {
      labels: c.Config.Labels,
      repoDigests: c.Image ? digests.get(c.Image) : [],
      publishesPorts: publishesPorts(c),
      isConnectedAgent: input.connectedAgent !== null && c.Id === input.connectedAgent,
    };
    const result = verifyAgent(evidence);
    if (result.verified) verified.add(c.Id);
    else rejected.set(c.Id, result.missing);
  }
  return { verified, rejected };
}

/** `tcp://socket-proxy:2375` → `socket-proxy`; null for unix sockets and anything else. */
export function endpointHost(endpoint: string): string | null {
  try {
    const url = new URL(endpoint);
    return url.protocol === "tcp:" ? url.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

export function publishesPorts(inspect: NetworkedInspect): boolean {
  if (inspect.HostConfig.PublishAllPorts) return true;
  return Object.values(inspect.HostConfig.PortBindings ?? {}).some((list) => (list ?? []).length > 0);
}

/** Network ids this container is on. */
export function networkIds(inspect: NetworkedInspect): Set<string> {
  return new Set(
    Object.values(inspect.NetworkSettings?.Networks ?? {})
      .map((n) => n?.NetworkID ?? "")
      .filter(Boolean),
  );
}

/** Whether `host` reaches this container on one of `networks` (its name, aliases or DNS names there). */
export function reachableAs(inspect: NetworkedInspect, host: string, networks: Set<string>): boolean {
  const name = inspect.Name.replace(/^\//, "").toLowerCase();
  for (const n of Object.values(inspect.NetworkSettings?.Networks ?? {})) {
    if (!n?.NetworkID || !networks.has(n.NetworkID)) continue;
    const names = new Set([name, ...(n.Aliases ?? []), ...(n.DNSNames ?? [])].map((x) => x.toLowerCase()));
    if (names.has(host)) return true;
  }
  return false;
}

/**
 * Ids of the verified socket proxies among `containers`, and why each other
 * candidate isn't one. `self` is Rampart's own container (null outside Docker,
 * or when this environment isn't the one Rampart runs in: nothing verifies then).
 */
export async function verifiedSocketProxies(input: {
  client: DockerClient;
  endpoint: string;
  self: NetworkedInspect | null;
  containers: readonly NetworkedInspect[];
}): Promise<{ verified: Set<string>; rejected: Map<string, string[]> }> {
  const verified = new Set<string>();
  const rejected = new Map<string, string[]>();
  const candidates = input.containers.filter((c) => selfComponent(c.Config.Labels) === "socket-proxy" && c.Id !== input.self?.Id);
  if (!candidates.length) return { verified, rejected };
  const host = endpointHost(input.endpoint);
  const selfNetworks = input.self ? networkIds(input.self) : new Set<string>();
  const digests = await repoDigests(input.client, candidates);
  for (const c of candidates) {
    const evidence: SocketProxyEvidence = {
      labels: c.Config.Labels,
      repoDigests: c.Image ? digests.get(c.Image) : [],
      publishesPorts: publishesPorts(c),
      rampartConnectsThroughIt: host !== null && selfNetworks.size > 0 && reachableAs(c, host, selfNetworks),
    };
    const result = verifySocketProxy(evidence);
    if (result.verified) verified.add(c.Id);
    else rejected.set(c.Id, result.missing);
  }
  return { verified, rejected };
}
