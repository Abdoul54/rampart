import { join } from "node:path";
import type { Duplex } from "node:stream";
import { AGENT_CLOSE, CONTROL_PINS, LocalEndpoint, MAX_SOCKET_PATH, type SignedPins, TunnelClient, type TunnelLimits } from "@rampart/tunnel";
import type { WebSocket } from "ws";
import { AppError } from "../../lib/errors.ts";

/** An environment id is a UUID: its socket is `<dir>/<uuid>.sock`. */
const SOCKET_NAME_LENGTH = "/00000000-0000-0000-0000-000000000000.sock".length;

/** Null when agent sockets fit in `dir`, else why not (a unix socket path is limited to about 100 bytes). */
export function agentsDirProblem(dir: string): string | null {
  const length = dir.length + SOCKET_NAME_LENGTH;
  if (length <= MAX_SOCKET_PATH) return null;
  return `The data directory's path is too long for agent sockets (${length} > ${MAX_SOCKET_PATH} characters): set RAMPART_DATA_DIR to a path of at most ${MAX_SOCKET_PATH - SOCKET_NAME_LENGTH - "/agents".length} characters`;
}

/** What Rampart knows about a connected agent's tunnel (live state: never stored). */
export interface TunnelInfo {
  remoteAddress: string | null;
  /** The agent key this tunnel authenticated with. */
  keyFingerprint: string;
  /** Rampart's identity the agent verified on this connection. */
  identityFingerprint: string;
  /** The container the agent says it runs in (verified posture exception). */
  containerId: string | null;
  connectedAt: Date;
}

interface Entry {
  endpoint: LocalEndpoint;
  live: { client: TunnelClient; ws: WebSocket; info: TunnelInfo } | null;
}

export interface TunnelRegistryOptions {
  /** Where the agents' local endpoints live: <data>/agents. */
  dir: string;
  limits?: Partial<TunnelLimits>;
  heartbeat?: { intervalMs?: number; timeoutMs?: number };
  /** A tunnel came up or went down (health checks, notifications). */
  onChange?: (envId: string, connected: boolean) => void;
  /** Is this tunnel still allowed? Returns a close code and reason when not (revoked, key replaced, identity rotated). */
  validate?: (envId: string, info: TunnelInfo) => { code: number; reason: string } | null;
  /** How often open tunnels are re-checked against `validate`. */
  revalidateMs?: number;
  log?: (line: string) => void;
}

/** A closing tunnel gets this long to send its close frame before it's cut. */
const CLOSE_GRACE_MS = 1_000;

/**
 * Agent environments, as Docker endpoints: each one is a unix socket in the
 * data dir (mode 600, never a network port) that forwards through the
 * agent's tunnel while it is connected, and answers "agent offline" while it
 * isn't. One tunnel per environment: a new connection replaces the old one.
 */
export class TunnelRegistry {
  readonly dir: string;
  readonly #opts: TunnelRegistryOptions;
  readonly #entries = new Map<string, Entry>();
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;

  constructor(opts: TunnelRegistryOptions) {
    this.dir = opts.dir;
    this.#opts = opts;
  }

  socketPath(envId: string): string {
    const path = join(this.dir, `${envId}.sock`);
    if (path.length > MAX_SOCKET_PATH) {
      // Admins adding an agent see why (the route is theirs only); the fix is the server's configuration.
      throw new AppError(500, "internal", agentsDirProblem(this.dir) ?? `The agent socket's path is too long (${path.length} > ${MAX_SOCKET_PATH} characters)`);
    }
    return path;
  }

  /** The Docker endpoint stored on the environment (what dockerode and compose use). */
  endpointFor(envId: string): string {
    return `unix://${this.socketPath(envId)}`;
  }

  /** Start answering at the environment's endpoint (idempotent). */
  async ensure(envId: string, label?: string): Promise<void> {
    if (this.#stopped || this.#entries.has(envId)) return;
    const endpoint = new LocalEndpoint({ path: this.socketPath(envId), ...(label ? { label } : {}) });
    const entry: Entry = { endpoint, live: null };
    this.#entries.set(envId, entry);
    try {
      await endpoint.listen();
    } catch (error) {
      this.#entries.delete(envId);
      throw error;
    }
  }

  /** At startup: an endpoint for every agent environment. */
  async start(agentEnvs: { id: string; name: string }[]): Promise<void> {
    for (const env of agentEnvs) {
      try {
        await this.ensure(env.id, env.name);
      } catch (error) {
        this.#log(`[agents] can't open the local endpoint of ${JSON.stringify(env.name)}: ${(error as Error).message}`);
      }
    }
    const every = this.#opts.revalidateMs ?? 30_000;
    this.#timer = setInterval(() => this.revalidate(), every);
    this.#timer.unref();
  }

  connected(envId: string): TunnelInfo | null {
    const live = this.#entries.get(envId)?.live;
    return live?.client.open ? live.info : null;
  }

  /**
   * Route the environment's endpoint through this agent connection. The
   * handshake is done; the WebSocket carries HTTP/2 from here on.
   */
  async attach(envId: string, label: string, ws: WebSocket, duplex: Duplex, info: TunnelInfo): Promise<TunnelClient> {
    const client = new TunnelClient(duplex, {
      ...(this.#opts.limits ? { limits: this.#opts.limits } : {}),
      ...(this.#opts.heartbeat ? { heartbeat: this.#opts.heartbeat } : {}),
    });
    try {
      await this.ensure(envId, label);
    } catch (error) {
      client.close("no local endpoint");
      this.#closeWs(ws, AGENT_CLOSE.goingAway, "Rampart can't serve this environment right now");
      throw error;
    }
    const entry = this.#entries.get(envId);
    if (!entry || this.#stopped) {
      client.close("Rampart is stopping");
      this.#closeWs(ws, AGENT_CLOSE.goingAway, "Rampart is stopping");
      return client;
    }
    if (entry.live) {
      this.#log(`[agents] ${JSON.stringify(label)}: a new connection replaces the open one`);
      this.#end(entry.live, AGENT_CLOSE.replaced, "replaced by a newer connection");
    }
    const live = { client, ws, info };
    entry.live = live;
    entry.endpoint.attach(client);
    this.#log(`[agents] ${JSON.stringify(label)} connected from ${info.remoteAddress ?? "an unknown address"}`);
    this.#opts.onChange?.(envId, true);
    void client.closed.then(() => {
      if (entry.live !== live) return;
      entry.live = null;
      this.#closeWs(ws, AGENT_CLOSE.goingAway, "tunnel closed");
      this.#log(`[agents] ${JSON.stringify(label)} disconnected`);
      if (!this.#stopped) this.#opts.onChange?.(envId, false);
    });
    return client;
  }

  /** Close the environment's tunnel, if any, telling the agent why. */
  disconnect(envId: string, code: number, reason: string): boolean {
    const entry = this.#entries.get(envId);
    if (!entry?.live) return false;
    this.#end(entry.live, code, reason);
    return true;
  }

  /** The environment is gone: close its tunnel and its socket. */
  async remove(envId: string): Promise<void> {
    const entry = this.#entries.get(envId);
    if (!entry) return;
    this.#entries.delete(envId);
    if (entry.live) this.#end(entry.live, AGENT_CLOSE.revoked, "environment removed");
    await entry.endpoint.close();
  }

  /** Close every tunnel that is no longer allowed. */
  revalidate(): number {
    const validate = this.#opts.validate;
    if (!validate) return 0;
    let closed = 0;
    for (const [envId, entry] of this.#entries) {
      if (!entry.live) continue;
      let verdict: ReturnType<typeof validate>;
      try {
        verdict = validate(envId, entry.live.info);
      } catch (error) {
        this.#log(`[agents] re-checking a tunnel failed: ${(error as Error).message}`);
        continue;
      }
      if (verdict) {
        this.#end(entry.live, verdict.code, verdict.reason);
        closed += 1;
      }
    }
    return closed;
  }

  /** Rampart's TLS certificate changed: send every connected agent the new pins (signed). */
  async pushPins(signed: SignedPins): Promise<{ sent: number; failed: number }> {
    let sent = 0;
    let failed = 0;
    await Promise.all(
      [...this.#entries.values()].map(async (entry) => {
        if (!entry.live?.client.open) return;
        const status = await entry.live.client.control(CONTROL_PINS, signed);
        if (status === 204) sent += 1;
        else failed += 1;
      }),
    );
    return { sent, failed };
  }

  /** Shutdown: tell agents Rampart is going away (they reconnect), then close the sockets. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    for (const entry of entries) if (entry.live) this.#end(entry.live, AGENT_CLOSE.goingAway, "Rampart is restarting");
    await Promise.all(entries.map((entry) => entry.endpoint.close()));
  }

  #end(live: { client: TunnelClient; ws: WebSocket }, code: number, reason: string): void {
    this.#closeWs(live.ws, code, reason);
    // The close frame goes out first; the tunnel is cut whatever the agent does.
    const timer = setTimeout(() => live.client.close(reason), CLOSE_GRACE_MS);
    timer.unref();
    void live.client.closed.then(() => clearTimeout(timer));
  }

  #closeWs(ws: WebSocket, code: number, reason: string): void {
    try {
      if (ws.readyState === ws.OPEN) ws.close(code, reason.slice(0, 120));
    } catch {
      // already closing
    }
  }

  #log(line: string): void {
    (this.#opts.log ?? console.log)(line);
  }
}
