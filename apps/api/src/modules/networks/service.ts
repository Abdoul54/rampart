import type { NetworkDetail, NetworkSummary, PrunePreview, PruneResult, ResourceUser } from "@rampart/shared";
import { callDocker, dockerMessage } from "../../lib/docker-call.ts";
import { errors } from "../../lib/errors.ts";
import { redactLabel, redactOption } from "../containers/redact.ts";
import { type ResourceUsage, resourceUsage } from "../containers/usage.ts";
import { DOCKER_ACTION_TIMEOUT_MS, type DockerClient, type DockerClients } from "../environments/docker.ts";
import type { EnvironmentService } from "../environments/service.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");

const NOT_FOUND = "Network not found";
/** Docker's predefined networks (and swarm's): Docker refuses to remove them. */
const BUILT_IN_NAMES = new Set(["bridge", "host", "none", "ingress", "docker_gwbridge"]);

export function isBuiltInNetwork(name: string, driver: string): boolean {
  return BUILT_IN_NAMES.has(name) || driver === "host" || driver === "null";
}

function created(v: unknown): string | null {
  const s = str(v);
  return !s || s.startsWith("0001-01-01") ? null : s;
}

export function toNetworkSummary(raw: Json, users: ResourceUser[], isSelf: boolean): NetworkSummary {
  const id = str(raw.Id);
  const name = str(raw.Name);
  const driver = str(raw.Driver);
  const ipam = arr(obj(raw.IPAM).Config).map(obj);
  const labels = obj(raw.Labels);
  return {
    id,
    shortId: id.slice(0, 12),
    name,
    driver,
    scope: str(raw.Scope),
    internal: raw.Internal === true,
    attachable: raw.Attachable === true,
    ipv6: raw.EnableIPv6 === true,
    subnets: ipam.map((c) => str(c.Subnet)).filter(Boolean),
    gateways: ipam.map((c) => str(c.Gateway)).filter(Boolean),
    builtIn: isBuiltInNetwork(name, driver),
    project: str(labels["com.docker.compose.project"]) || null,
    containers: users.length,
    created: created(raw.Created),
    isSelf,
  };
}

/** Networks, live from Docker. Prune removes exactly what it previews, one by one. */
export class NetworkService {
  readonly #environments: EnvironmentService;
  readonly #clients: DockerClients;
  readonly #selfId: string | null;

  constructor(deps: { environments: EnvironmentService; clients: DockerClients; selfContainerId: string | null }) {
    this.#environments = deps.environments;
    this.#clients = deps.clients;
    this.#selfId = deps.selfContainerId;
  }

  #client(envId: string): DockerClient {
    return this.#clients.get(this.#environments.require(envId));
  }

  async #usage(client: DockerClient): Promise<ResourceUsage> {
    return resourceUsage(await callDocker(() => client.listContainers({ all: true })), this.#selfId);
  }

  async #summaries(client: DockerClient): Promise<NetworkSummary[]> {
    const [raw, usage] = await Promise.all([callDocker(() => client.listNetworks()), this.#usage(client)]);
    return raw
      .map((n) => {
        const id = str(n.Id);
        return toNetworkSummary(n, usage.networks.get(id) ?? [], usage.self.networks.has(id));
      })
      .sort((a, b) => Number(b.builtIn) - Number(a.builtIn) || a.name.localeCompare(b.name));
  }

  list(envId: string): Promise<NetworkSummary[]> {
    return this.#summaries(this.#client(envId));
  }

  async #inspect(client: DockerClient, ref: string) {
    const [raw, usage] = await Promise.all([callDocker(() => client.getNetwork(ref).inspect(), { notFound: NOT_FOUND }), this.#usage(client)]);
    const id = str(raw.Id);
    return { raw, usage, summary: toNetworkSummary(raw, usage.networks.get(id) ?? [], usage.self.networks.has(id)) };
  }

  async detail(envId: string, ref: string): Promise<NetworkDetail> {
    const { raw, usage, summary } = await this.#inspect(this.#client(envId), ref);
    // Inspect lists attached running containers with their addresses; the
    // container list adds stopped ones still connected.
    const attached = obj(raw.Containers);
    const users = usage.networks.get(summary.id) ?? [];
    const usedBy = users.map((u) => {
      const a = obj(attached[u.id]);
      return { ...u, ipv4: str(a.IPv4Address) || null, ipv6: str(a.IPv6Address) || null };
    });
    return {
      ...summary,
      options: Object.entries(obj(raw.Options)).map(([k, v]) => redactOption(k, str(v))),
      labels: Object.entries(obj(raw.Labels))
        .map(([k, v]) => redactLabel(k, str(v)))
        .sort((a, b) => a.key.localeCompare(b.key)),
      usedBy,
    };
  }

  async prepare(envId: string, ref: string): Promise<NetworkSummary> {
    return (await this.#inspect(this.#client(envId), ref)).summary;
  }

  async remove(envId: string, network: NetworkSummary, confirmName: string): Promise<void> {
    if (confirmName !== network.name) throw errors.badRequest("Type the network name exactly to confirm");
    if (network.builtIn) throw errors.badRequest(`${network.name} is one of Docker's built-in networks and can't be removed`);
    if (network.isSelf) throw errors.conflict("Rampart itself is attached to this network; it can't be removed from here");
    if (network.containers > 0) {
      throw errors.conflict(`${network.containers} container${network.containers === 1 ? " is" : "s are"} attached. Remove or disconnect them first.`);
    }
    this.#environments.requireWritable(envId);
    const client = this.#client(envId);
    await callDocker(() => client.getNetwork(network.id).remove(), { ms: DOCKER_ACTION_TIMEOUT_MS, notFound: NOT_FOUND });
  }

  async #candidates(client: DockerClient): Promise<NetworkSummary[]> {
    return (await this.#summaries(client)).filter((n) => !n.builtIn && !n.isSelf && n.containers === 0);
  }

  async prunePreview(envId: string): Promise<PrunePreview> {
    const items = await this.#candidates(this.#client(envId));
    return { items: items.map((n) => ({ id: n.id, name: n.name, size: null })), totalBytes: null };
  }

  /** Removes the unused networks one by one; anything now in use is skipped. */
  async prune(envId: string, confirmName: string): Promise<PruneResult> {
    const env = this.#environments.requireWritable(envId);
    if (confirmName !== env.name) throw errors.badRequest("Type the environment name exactly to confirm");
    const client = this.#client(envId);
    const result: PruneResult = { deleted: [], spaceReclaimed: null, skipped: [] };
    for (const n of await this.#candidates(client)) {
      try {
        await callDocker(() => client.getNetwork(n.id).remove(), { ms: DOCKER_ACTION_TIMEOUT_MS, notFound: NOT_FOUND });
        result.deleted.push(n.name);
      } catch (error) {
        result.skipped.push({ name: n.name, reason: dockerMessage(error) });
      }
    }
    return result;
  }
}
