import {
  type ContainerDetail,
  type ContainerHealth,
  type ContainerState,
  type ContainerSummary,
  type PortMapping,
  COMPONENT_LABEL,
  SELF_LABEL,
} from "@rampart/shared";
import { redactArgs, redactEnvEntry, redactInspect, redactLabel } from "./redact.ts";

export {
  containerActionSchema,
  containerRefSchema,
  removeContainerSchema,
  revealEnvSchema,
} from "@rampart/shared";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const strings = (v: unknown): string[] => arr(v).filter((x): x is string => typeof x === "string");

/** Docker reports "never" as the zero time. */
const time = (v: unknown): string | null => {
  const s = str(v);
  return !s || s.startsWith("0001-01-01") ? null : s;
};

/**
 * Rampart's own containers (the app, its socket proxy): acting on them takes
 * this dashboard down. An agent carries `rampart.self` too, but it runs on
 * another host and is managed like any other container there.
 */
export function isSelfContainer(raw: { id: string; labels: Json }, selfContainerId: string | null): boolean {
  if (selfContainerId !== null && raw.id === selfContainerId) return true;
  return raw.labels[SELF_LABEL] === "true" && raw.labels[COMPONENT_LABEL] !== "agent";
}

/** On an agent environment: the container its connected agent reported, if it did. */
export interface AgentHint {
  containerId: string | null;
}

/**
 * The agent environment's own agent: the container it reported when it
 * connected or, when it reported none, the one labelled as an agent. Only
 * decides whether to ask for a stronger confirmation, never an exemption.
 */
export function isAgentContainer(raw: { id: string; labels: Json }, agent: AgentHint | null): boolean {
  if (agent === null) return false;
  if (agent.containerId !== null) return raw.id === agent.containerId;
  return raw.labels[SELF_LABEL] === "true" && raw.labels[COMPONENT_LABEL] === "agent";
}

function healthOf(healthStatus: unknown, statusText: string): ContainerHealth {
  const s = str(healthStatus);
  if (s === "healthy" || s === "unhealthy" || s === "starting") return s;
  // Older engines only expose health inside the status text.
  const m = /\((healthy|unhealthy|health: starting)\)/.exec(statusText);
  if (!m) return null;
  return m[1] === "health: starting" ? "starting" : (m[1] as "healthy" | "unhealthy");
}

/** Docker lists IPv4 and IPv6 bindings separately; show each mapping once. */
function listPorts(raw: unknown): PortMapping[] {
  const seen = new Map<string, PortMapping>();
  for (const p of arr(raw).map(obj)) {
    const mapping: PortMapping = {
      ip: str(p.IP) || null,
      privatePort: num(p.PrivatePort),
      publicPort: typeof p.PublicPort === "number" ? p.PublicPort : null,
      type: str(p.Type) || "tcp",
    };
    const key = `${mapping.publicPort}:${mapping.privatePort}/${mapping.type}`;
    if (!seen.has(key)) seen.set(key, mapping);
  }
  return [...seen.values()].sort((a, b) => a.privatePort - b.privatePort || (a.publicPort ?? 0) - (b.publicPort ?? 0));
}

/** `NetworkSettings.Ports` from inspect: { "80/tcp": [{ HostIp, HostPort }] | null }. */
function inspectPorts(raw: unknown): PortMapping[] {
  const out: PortMapping[] = [];
  for (const [spec, bindings] of Object.entries(obj(raw))) {
    const [port, type = "tcp"] = spec.split("/");
    const privatePort = Number(port);
    const list = arr(bindings).map(obj);
    if (list.length === 0) out.push({ ip: null, privatePort, publicPort: null, type });
    for (const b of list) {
      out.push({ ip: str(b.HostIp) || null, privatePort, publicPort: Number(b.HostPort) || null, type });
    }
  }
  return listPorts(out.map((p) => ({ IP: p.ip ?? "", PrivatePort: p.privatePort, PublicPort: p.publicPort ?? undefined, Type: p.type })));
}

export function toContainerSummary(raw: Json, selfContainerId: string | null, agent: AgentHint | null = null): ContainerSummary {
  const labels = obj(raw.Labels);
  const id = str(raw.Id);
  const status = str(raw.Status);
  return {
    id,
    name: (strings(raw.Names)[0] ?? id.slice(0, 12)).replace(/^\//, ""),
    image: str(raw.Image),
    imageId: str(raw.ImageID),
    state: (str(raw.State) || "created") as ContainerState,
    status,
    created: new Date(num(raw.Created) * 1000).toISOString(),
    ports: listPorts(raw.Ports),
    stack: str(labels["com.docker.compose.project"]) || null,
    service: str(labels["com.docker.compose.service"]) || null,
    health: healthOf(obj(raw.Health).Status, status),
    isSelf: isSelfContainer({ id, labels }, selfContainerId),
    isAgent: isAgentContainer({ id, labels }, agent),
  };
}

export function containerIdentity(raw: Json) {
  const config = obj(raw.Config);
  return {
    id: str(raw.Id),
    name: str(raw.Name).replace(/^\//, ""),
    image: str(config.Image),
    labels: obj(config.Labels),
  };
}

export function toContainerDetail(raw: Json, selfContainerId: string | null, agent: AgentHint | null = null): ContainerDetail {
  const config = obj(raw.Config);
  const host = obj(raw.HostConfig);
  const state = obj(raw.State);
  const network = obj(raw.NetworkSettings);
  const identity = containerIdentity(raw);
  const health = obj(state.Health);
  const healthStatus = str(health.Status);
  const pids = num(host.PidsLimit);

  return {
    id: identity.id,
    name: identity.name,
    image: identity.image,
    imageId: str(raw.Image),
    created: str(raw.Created),
    stack: str(identity.labels["com.docker.compose.project"]) || null,
    isSelf: isSelfContainer(identity, selfContainerId),
    isAgent: isAgentContainer(identity, agent),
    state: {
      status: (str(state.Status) || "created") as ContainerState,
      startedAt: time(state.StartedAt),
      finishedAt: time(state.FinishedAt),
      exitCode: typeof state.ExitCode === "number" ? state.ExitCode : null,
      oomKilled: state.OOMKilled === true,
      restartCount: num(raw.RestartCount),
      health:
        healthStatus === "healthy" || healthStatus === "unhealthy" || healthStatus === "starting"
          ? { status: healthStatus, failingStreak: num(health.FailingStreak) }
          : null,
    },
    ports: inspectPorts(network.Ports),
    mounts: arr(raw.Mounts)
      .map(obj)
      .map((m) => ({
        type: str(m.Type),
        source: str(m.Source),
        destination: str(m.Destination),
        name: str(m.Name) || null,
        readOnly: m.RW === false,
      })),
    networks: Object.entries(obj(network.Networks)).map(([name, n]) => ({
      name,
      ipAddress: str(obj(n).IPAddress) || null,
      gateway: str(obj(n).Gateway) || null,
      aliases: strings(obj(n).Aliases),
    })),
    restartPolicy: {
      name: str(obj(host.RestartPolicy).Name) || "no",
      maxRetries: num(obj(host.RestartPolicy).MaximumRetryCount),
    },
    resources: {
      memoryBytes: num(host.Memory),
      nanoCpus: num(host.NanoCpus),
      cpuShares: num(host.CpuShares),
      pidsLimit: pids > 0 ? pids : null,
    },
    user: str(config.User),
    privileged: host.Privileged === true,
    readOnlyRootfs: host.ReadonlyRootfs === true,
    command: redactArgs(strings(config.Cmd)),
    entrypoint: redactArgs(strings(config.Entrypoint)),
    env: strings(config.Env).map(redactEnvEntry),
    labels: Object.entries(identity.labels)
      .map(([key, value]) => redactLabel(key, str(value)))
      .sort((a, b) => a.key.localeCompare(b.key)),
    inspect: redactInspect(raw),
  };
}

/** Unredacted value of one env var, or undefined. */
export function envValue(raw: Json, name: string): string | undefined {
  for (const entry of strings(obj(raw.Config).Env)) {
    const eq = entry.indexOf("=");
    if ((eq === -1 ? entry : entry.slice(0, eq)) === name) return eq === -1 ? "" : entry.slice(eq + 1);
  }
  return undefined;
}
