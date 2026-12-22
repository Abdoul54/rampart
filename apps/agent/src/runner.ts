import {
  AGENT_CLOSE,
  type AgentConnection,
  AgentConnectError,
  type AgentFacts,
  backoffDelay,
  type ConnectOptions,
  connectAgent,
  formatRelayLog,
} from "@rampart/tunnel";
import type { AgentConfig } from "./config.ts";
import type { AgentStore } from "./state.ts";

/** Retry interval when only a person can fix it (revoked, identity changed, pin mismatch…). */
export const SLOW_RETRY_MS = 10 * 60_000;
/** A connection that stayed up this long resets the backoff. */
export const STABLE_AFTER_MS = 60_000;

export type Outcome = { kind: "closed"; code: number; reason: string } | { kind: "error"; error: unknown };

export interface Step {
  /** How long to wait before the next attempt. */
  delayMs: number;
  /** waiting: needs a person; retrying: transient. */
  state: "waiting" | "retrying";
  message: string;
}

/**
 * What to do after a connection ends or fails. Transient problems back off
 * (1 s to 60 s, with jitter); problems only a person can fix are reported
 * once, clearly, and retried every 10 minutes without hammering Rampart.
 */
export function nextStep(outcome: Outcome, attempt: number, ctx: { url: string; random?: () => number }): Step {
  const backoff = backoffDelay(attempt, ctx.random ? { random: ctx.random } : {});
  const waiting = (message: string, delayMs = SLOW_RETRY_MS): Step => ({ delayMs, state: "waiting", message });
  const retrying = (message: string, delayMs = backoff): Step => ({ delayMs, state: "retrying", message });
  const reenroll = "Create a new token in Rampart (Environments → this environment → Re-enroll) and run the agent with it.";

  const code = outcome.kind === "closed" ? outcome.code : outcome.error instanceof AgentConnectError ? outcome.error.closeCode : undefined;
  switch (code) {
    case AGENT_CLOSE.revoked:
      return waiting(`Rampart revoked this agent, or its environment was deleted. ${reenroll}`);
    case AGENT_CLOSE.unauthorized:
      return waiting(`Rampart doesn't recognise this agent's key (a different Rampart at ${ctx.url}, or its identity was rotated). ${reenroll}`);
    case AGENT_CLOSE.identityChanged:
      return waiting(`Rampart couldn't prove the identity this agent enrolled with. If Rampart's identity was rotated, enroll again; if not, something else is answering at ${ctx.url}.`);
    case AGENT_CLOSE.incompatible:
      return waiting("Rampart and this agent don't speak the same tunnel protocol: run the agent image with the same version as Rampart.");
    case AGENT_CLOSE.replaced:
      return retrying("Another agent connected with this agent's key and replaced it (a copy of its data volume running elsewhere?).", 60_000 + backoff);
    case AGENT_CLOSE.rateLimited:
      return retrying("Rampart is rate-limiting connections from this address.", Math.max(30_000, backoff));
    case AGENT_CLOSE.goingAway:
      return retrying("Rampart closed the connection (restarting or stopping).");
    default:
      break;
  }
  if (outcome.kind === "error" && outcome.error instanceof AgentConnectError) {
    const e = outcome.error;
    switch (e.code) {
      case "pin_mismatch":
        return waiting(
          `Rampart presents TLS key ${e.seenPin ?? "(none)"}, which this agent didn't pin. If Rampart's certificate key was replaced while the agent was offline, compare it with the pin Rampart shows and run \`rampart-agent repin <pin>\`; otherwise something else answers at ${ctx.url}.`,
        );
      case "tls":
        return waiting(`${e.message}. With RAMPART_CA=system, Rampart's certificate must be trusted by the system CAs.`);
      case "identity":
        return waiting(`${e.message}.`);
      case "protocol":
        return e.closeCode === AGENT_CLOSE.incompatible ? waiting("Rampart and this agent don't speak the same tunnel protocol: run the agent image with the same version as Rampart.") : retrying(e.message);
      default:
        return retrying(e.message);
    }
  }
  if (outcome.kind === "closed") return retrying(`The connection to Rampart closed (${outcome.code}${outcome.reason ? `: ${outcome.reason}` : ""}).`);
  return retrying(`Can't connect to Rampart: ${(outcome.error as Error)?.message ?? String(outcome.error)}`);
}

export interface RunnerDeps {
  config: AgentConfig;
  store: AgentStore;
  facts: () => Promise<AgentFacts>;
  log: (line: string) => void;
  /** Injected in tests. */
  connect?: (opts: ConnectOptions) => Promise<AgentConnection>;
  now?: () => number;
  random?: () => number;
  heartbeat?: ConnectOptions["heartbeat"];
}

/** Keeps the agent connected to Rampart until stop(). */
export class AgentRunner {
  readonly #deps: RunnerDeps;
  #stopped = false;
  #conn: AgentConnection | null = null;
  #wake: (() => void) | null = null;
  #lastMessage = "";

  constructor(deps: RunnerDeps) {
    this.#deps = deps;
  }

  async run(): Promise<void> {
    const { store, log } = this.#deps;
    const now = this.#deps.now ?? Date.now;
    const connect = this.#deps.connect ?? connectAgent;
    let attempt = 0;
    while (!this.#stopped) {
      // Read every time: `rampart-agent repin` may have changed the pins.
      const state = store.state();
      const key = store.key();
      if (!state || !key) {
        const message = "Not enrolled: run the agent once with the enrollment command Rampart shows (RAMPART_ENROLL_TOKEN…).";
        store.saveStatus({ state: "not_enrolled", since: new Date(now()).toISOString(), message });
        log(`[agent] ${message}`);
        return;
      }
      store.saveStatus({ state: "connecting", since: new Date(now()).toISOString() });
      let outcome: Outcome;
      let startedAt = now();
      try {
        const facts = await this.#deps.facts();
        const conn = await connect({
          url: state.url,
          trust: state.trust,
          key,
          environmentId: state.environmentId,
          identityPublicKey: state.identityPublicKey,
          facts,
          docker: this.#deps.config.docker,
          mode: this.#deps.config.mode,
          log: (entry) => log(`[relay] ${formatRelayLog(entry)}`),
          // Rampart's certificate changed: it sent the new pins, signed by its identity.
          onPins: (pins) => {
            const current = store.state();
            if (!current || !("pins" in current.trust)) return; // RAMPART_CA=system: pins don't apply
            if (current.trust.pins.length === pins.length && current.trust.pins.every((p, i) => p === pins[i])) return;
            store.savePins(pins);
            log(`[agent] Rampart's TLS key changed: now pinning ${pins.join(", ")} (signed by Rampart's identity)`);
          },
          ...(this.#deps.heartbeat ? { heartbeat: this.#deps.heartbeat } : {}),
        });
        if (this.#stopped) {
          conn.close();
          break;
        }
        this.#conn = conn;
        startedAt = now();
        this.#lastMessage = "";
        store.saveStatus({ state: "connected", since: new Date(startedAt).toISOString() });
        log(`[agent] connected to ${state.url} as environment ${JSON.stringify(state.environmentName)} (mode ${this.#deps.config.mode})`);
        const { code, reason } = await conn.closed;
        this.#conn = null;
        if (this.#stopped) break;
        outcome = { kind: "closed", code, reason };
      } catch (error) {
        if (this.#stopped) break;
        outcome = { kind: "error", error };
      }
      if (now() - startedAt >= STABLE_AFTER_MS) attempt = 0;
      const step = nextStep(outcome, attempt, { url: state.url, ...(this.#deps.random ? { random: this.#deps.random } : {}) });
      attempt += 1;
      const retryAt = new Date(now() + step.delayMs).toISOString();
      if (step.state === "waiting") store.saveStatus({ state: "waiting", since: new Date(now()).toISOString(), message: step.message, retryAt });
      else store.saveStatus({ state: "connecting", since: new Date(now()).toISOString(), message: step.message });
      // Same problem again: say it once, not every few seconds.
      if (step.message !== this.#lastMessage) log(`[agent] ${step.message} Retrying in ${Math.round(step.delayMs / 1000)} s.`);
      this.#lastMessage = step.message;
      await this.#sleep(step.delayMs);
    }
  }

  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.#wake = done;
    });
  }

  /** Close the tunnel (Rampart sees "going away") and end run(). */
  stop(): void {
    this.#stopped = true;
    this.#conn?.close();
    this.#wake?.();
  }
}
