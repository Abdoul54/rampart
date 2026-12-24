import { type Db, eq, schema } from "@rampart/db";
import type { TunnelLimits } from "@rampart/tunnel";
import type { HealthMonitor } from "../environments/health.ts";
import type { EnvironmentService } from "../environments/service.ts";
import { RampartIdentity } from "./identity.ts";
import { AgentService } from "./service.ts";
import { agentsDirProblem, TunnelRegistry } from "./tunnels.ts";

export interface AgentsWiring {
  identity: RampartIdentity;
  tunnels: TunnelRegistry;
  agents: AgentService;
  /** An agent connected or disconnected (the scanner's queue listens). */
  onTunnelChange: (envId: string) => void;
  /** Startup: endpoints for the agent environments (moved data dir included), then the re-check loop. */
  start(): Promise<void>;
}

/**
 * The agents module: Rampart's identity, the tunnel registry and the
 * service, hooked to the health monitor (a tunnel coming up or down
 * re-checks the environment, which feeds notifications) and to environment
 * deletion (its tunnel and socket go with it).
 */
export function createAgents(deps: {
  db: Db;
  dataDir: string;
  /** <data>/agents: the agents' local endpoints (unix sockets). */
  agentsDir: string;
  environments: EnvironmentService;
  monitor: HealthMonitor;
  tlsPins: () => string[] | null;
  defaultUrl: string | null;
  limits?: Partial<TunnelLimits>;
  heartbeat?: { intervalMs?: number; timeoutMs?: number };
  revalidateMs?: number;
  now?: () => Date;
  log?: (line: string) => void;
}): AgentsWiring {
  const identity = new RampartIdentity(deps.dataDir);
  let agents: AgentService | null = null;
  const tunnels = new TunnelRegistry({
    dir: deps.agentsDir,
    ...(deps.limits ? { limits: deps.limits } : {}),
    ...(deps.heartbeat ? { heartbeat: deps.heartbeat } : {}),
    ...(deps.revalidateMs ? { revalidateMs: deps.revalidateMs } : {}),
    ...(deps.log ? { log: deps.log } : {}),
    validate: (envId, info) => agents?.validate(envId, info) ?? null,
    onChange: (envId) => {
      const row = deps.environments.get(envId);
      if (row) void deps.monitor.check(row);
      wiring.onTunnelChange(envId);
    },
  });
  agents = new AgentService({
    db: deps.db,
    identity,
    tunnels,
    tlsPins: deps.tlsPins,
    defaultUrl: deps.defaultUrl,
    ...(deps.now ? { now: deps.now } : {}),
  });
  deps.environments.agentMode = (envId) => agents?.reportedMode(envId) ?? null;
  deps.environments.agentContainer = (envId) => tunnels.connected(envId)?.containerId ?? null;
  deps.environments.onRemoved.push((row) => {
    if (row.type === "agent") void tunnels.remove(row.id);
  });

  const wiring: AgentsWiring = {
    identity,
    tunnels,
    agents,
    onTunnelChange: () => {},
    async start() {
      const dirProblem = agentsDirProblem(deps.agentsDir);
      if (dirProblem) (deps.log ?? console.warn)(`[agents] ${dirProblem}. Agent environments can't be added until then.`);
      const created = identity.ensure();
      if (created.created) (deps.log ?? console.log)(`[agents] Generated Rampart's identity key at ${identity.path} (mode 600). Back it up with the database: without it, every agent must enroll again.`);
      const agentEnvs = deps.environments.list().filter((row) => row.type === "agent");
      for (const row of agentEnvs) {
        const endpoint = tunnels.endpointFor(row.id);
        if (row.endpoint !== endpoint) {
          // The data dir moved: the socket moves with it.
          deps.db.update(schema.environments).set({ endpoint }).where(eq(schema.environments.id, row.id)).run();
        }
      }
      await tunnels.start(agentEnvs.map((row) => ({ id: row.id, name: row.name })));
    },
  };
  return wiring;
}
