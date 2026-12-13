import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import type { AgentMode } from "../allowlist.ts";
import { type AgentTunnel, type DockerTarget, type RelayLogEntry, serveAgentTunnel } from "../agent-side.ts";
import { DEFAULT_LIMITS, type TunnelLimits } from "../limits.ts";
import { LocalEndpoint, TunnelClient } from "../rampart-side.ts";
import { webSocketDuplex } from "../wire.ts";

export interface PairOptions {
  docker: DockerTarget;
  mode?: AgentMode;
  agentLimits?: Partial<TunnelLimits>;
  rampartLimits?: Partial<TunnelLimits>;
  /** Both sides' heartbeats, unless set per side. */
  heartbeat?: { intervalMs?: number; timeoutMs?: number };
  agentHeartbeat?: { intervalMs?: number; timeoutMs?: number };
  rampartHeartbeat?: { intervalMs?: number; timeoutMs?: number };
}

export interface Pair {
  client: TunnelClient;
  agent: AgentTunnel;
  logs: RelayLogEntry[];
  /** The agent's WebSocket (to cut or stall the link in tests). */
  agentSocket: WebSocket;
  rampartSocket: WebSocket;
  close(): Promise<void>;
}

/**
 * Both ends of one tunnel over a real WebSocket on loopback: Rampart is the
 * WebSocket server and HTTP/2 client, the agent the WebSocket client and
 * HTTP/2 server, as in production.
 */
export async function connectPair(opts: PairOptions): Promise<Pair> {
  const max = DEFAULT_LIMITS.maxMessageBytes;
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, maxPayload: max });
  await once(wss, "listening");
  const accepted = once(wss, "connection") as Promise<[WebSocket]>;
  const agentSocket = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, { maxPayload: max });
  await once(agentSocket, "open");
  const [rampartSocket] = await accepted;

  const logs: RelayLogEntry[] = [];
  const agent = serveAgentTunnel(webSocketDuplex(agentSocket, { maxMessageBytes: max }), {
    docker: opts.docker,
    mode: opts.mode ?? "full",
    log: (entry) => logs.push(entry),
    ...(opts.agentLimits ? { limits: opts.agentLimits } : {}),
    ...((opts.agentHeartbeat ?? opts.heartbeat) ? { heartbeat: opts.agentHeartbeat ?? opts.heartbeat } : {}),
  });
  const client = new TunnelClient(webSocketDuplex(rampartSocket, { maxMessageBytes: max }), {
    ...(opts.rampartLimits ? { limits: opts.rampartLimits } : {}),
    ...((opts.rampartHeartbeat ?? opts.heartbeat) ? { heartbeat: opts.rampartHeartbeat ?? opts.heartbeat } : {}),
  });

  return {
    client,
    agent,
    logs,
    agentSocket,
    rampartSocket,
    async close() {
      client.close();
      agent.close();
      await Promise.all([client.closed, agent.closed]);
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

/** A local endpoint in a fresh temp folder. */
export async function localEndpoint(label = "edge"): Promise<{ endpoint: LocalEndpoint; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "rampart-ep-"));
  const endpoint = new LocalEndpoint({ path: join(dir, "agents", "env.sock"), label });
  await endpoint.listen();
  return {
    endpoint,
    async cleanup() {
      await endpoint.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
