import {
  AgentConnectError,
  type AgentFacts,
  type ConnectOptions,
  type AgentConnection,
  type EnrollOptions,
  type Enrollment,
  enrollAgent,
  fingerprint,
  isSpkiPin,
  openRampartTls,
} from "@rampart/tunnel";
import pkg from "../package.json" with { type: "json" };
import { type AgentConfig, ConfigError, loadConfig } from "./config.ts";
import { hostName, selfContainerId } from "./host.ts";
import { AgentRunner } from "./runner.ts";
import { AgentStore, generateKey, StateError } from "./state.ts";

export const VERSION: string = pkg.version;

/** sysexits: a setting is wrong; restarting won't help. */
export const EXIT_CONFIG = 78;
export const EXIT_USAGE = 64;

export const USAGE = `Rampart agent ${VERSION}: connects this Docker host to Rampart. It dials out over TLS and never listens.

Usage: rampart-agent [command]

  run            (default) enroll if RAMPART_ENROLL_TOKEN holds a new token, then stay connected
  enroll         spend RAMPART_ENROLL_TOKEN and exit (then run the agent without the token)
  repin          show the TLS key Rampart presents now
  repin <pin>    pin that key (sha256/…) after checking it matches the one Rampart's UI shows
  status         what the agent is enrolled with and whether it's connected
  health         exit 0 if connected (the image's healthcheck)
  version        print the version

Settings (environment): RAMPART_URL, RAMPART_ENROLL_TOKEN, RAMPART_PIN or RAMPART_CA=system,
RAMPART_IDENTITY (only to enroll), RAMPART_AGENT_MODE=full|read-only, DOCKER_HOST, RAMPART_AGENT_DATA.`;

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  env: Record<string, string | undefined>;
  /** Injected in tests. */
  enroll?: (opts: EnrollOptions) => Promise<Enrollment>;
  connect?: (opts: ConnectOptions) => Promise<AgentConnection>;
  facts?: (config: AgentConfig) => Promise<AgentFacts>;
  /** run: called with the runner once it starts, to stop it (signals, tests). */
  onRunner?: (runner: AgentRunner) => void;
}

async function defaultFacts(config: AgentConfig): Promise<AgentFacts> {
  const containerId = selfContainerId();
  return { version: VERSION, mode: config.mode, hostname: await hostName(config.docker), ...(containerId ? { containerId } : {}) };
}

function dataDir(env: CliIo["env"]): string {
  return env.RAMPART_AGENT_DATA?.trim() || "/data";
}

/**
 * Spend the token in the config, unless this agent already did. A fresh key
 * every time: the one Rampart knew before stops working once this succeeds.
 */
async function enrollIfNew(config: AgentConfig, store: AgentStore, io: CliIo): Promise<"enrolled" | "already"> {
  const enroll = config.enroll;
  if (!enroll) throw new ConfigError("RAMPART_ENROLL_TOKEN isn't set: copy the enrollment command from Rampart");
  const current = store.state();
  if (current && current.tokenId === enroll.tokenId) return "already";
  const key = generateKey();
  const facts = await (io.facts ?? defaultFacts)(config);
  io.out(`[agent] enrolling with Rampart at ${enroll.url} (identity ${enroll.identityFingerprint})`);
  const result = await (io.enroll ?? enrollAgent)({
    url: enroll.url,
    trust: enroll.trust,
    token: enroll.token,
    identityFingerprint: enroll.identityFingerprint,
    key,
    facts,
  });
  // Pins Rampart signed replace the command's (they may list a renewal's next key).
  const trust = result.pins && "pins" in enroll.trust ? { pins: result.pins } : enroll.trust;
  store.saveEnrollment(key, {
    version: 1,
    url: enroll.url,
    environmentId: result.environmentId,
    environmentName: result.environmentName,
    identityPublicKey: result.identityPublicKey,
    trust,
    enrolledAt: new Date().toISOString(),
    tokenId: enroll.tokenId,
  });
  io.out(`[agent] enrolled as environment ${JSON.stringify(result.environmentName)} (key ${fingerprint(key.publicKey)}); the token is spent and can be removed`);
  return "enrolled";
}

function describeMode(config: AgentConfig): string {
  return config.mode === "read-only"
    ? "read-only: Rampart can list, inspect and read logs and stats on this host, and this agent refuses anything that changes it"
    : "full: Rampart can manage this host's containers, images, volumes and networks (root-equivalent control). Use RAMPART_AGENT_MODE=read-only if it only needs to watch";
}

async function run(io: CliIo, config: AgentConfig, store: AgentStore): Promise<number> {
  store.saveStatus({ state: "starting", since: new Date().toISOString() });
  io.out(`[agent] Rampart agent ${VERSION}, mode ${describeMode(config)}`);
  if (config.enroll) {
    if ((await enrollIfNew(config, store, io)) === "already") {
      io.out("[agent] this agent already spent RAMPART_ENROLL_TOKEN: it can be removed from the environment");
    }
  }
  if (!store.state() || !store.key()) {
    io.err("[agent] not enrolled: run the enrollment command Rampart shows (Environments → Add → Agent) first");
    store.saveStatus({ state: "not_enrolled", since: new Date().toISOString(), message: "Not enrolled" });
    return EXIT_CONFIG;
  }
  const runner = new AgentRunner({
    config,
    store,
    facts: () => (io.facts ?? defaultFacts)(config),
    log: io.out,
    ...(io.connect ? { connect: io.connect } : {}),
  });
  io.onRunner?.(runner);
  await runner.run();
  return 0;
}

async function repin(io: CliIo, store: AgentStore, pin: string | undefined): Promise<number> {
  const state = store.state();
  if (!state) {
    io.err("Not enrolled: nothing to repin");
    return EXIT_CONFIG;
  }
  if (!("pins" in state.trust)) {
    io.err("This agent trusts the system CAs (RAMPART_CA=system): there are no pins to change");
    return EXIT_CONFIG;
  }
  const url = new URL(state.url);
  if (pin === undefined) {
    try {
      (await openRampartTls(url, state.trust)).destroy();
      io.out(`Rampart at ${state.url} presents a key this agent already pins (${state.trust.pins.join(", ")}): nothing to do.`);
      return 0;
    } catch (error) {
      if (error instanceof AgentConnectError && error.code === "pin_mismatch") {
        io.out(`Rampart at ${state.url} presents ${error.seenPin}`);
        io.out(`This agent pins ${state.trust.pins.join(", ")}.`);
        io.out("If Rampart's TLS key was replaced on purpose, check that pin against the one Rampart's UI shows (Environments → this environment), then run:");
        io.out(`  rampart-agent repin ${error.seenPin}`);
        return 1;
      }
      io.err((error as Error).message);
      return 1;
    }
  }
  // `docker exec` runs as root: files it wrote would be root's, and the agent (1000) couldn't read them.
  if (process.getuid?.() === 0) {
    io.err("Run this as the agent's user: docker exec -u 1000:1000 <container> node /app/agent.mjs repin <pin>");
    return EXIT_USAGE;
  }
  if (!isSpkiPin(pin)) {
    io.err(`${JSON.stringify(pin)} isn't a pin (sha256/<base64>)`);
    return EXIT_USAGE;
  }
  try {
    // Only a key Rampart presents right now: a typo can't lock the agent out.
    (await openRampartTls(url, { pins: [pin] })).destroy();
  } catch (error) {
    io.err(error instanceof AgentConnectError && error.code === "pin_mismatch" ? `Rampart presents ${error.seenPin}, not ${pin}: not pinning it` : (error as Error).message);
    return 1;
  }
  store.savePins([pin]);
  io.out(`Pinned ${pin}. The running agent uses it from its next connection attempt.`);
  return 0;
}

function status(io: CliIo, store: AgentStore): number {
  const state = store.state();
  const key = store.key();
  const s = store.status();
  if (!state) {
    io.out("Not enrolled.");
    return 1;
  }
  io.out(`Rampart:      ${state.url}`);
  io.out(`Environment:  ${state.environmentName} (${state.environmentId})`);
  io.out(`Identity:     ${fingerprint(state.identityPublicKey)}`);
  io.out(`TLS trust:    ${"pins" in state.trust ? state.trust.pins.join(", ") : "system CAs"}`);
  io.out(`Agent key:    ${key ? fingerprint(key.publicKey) : "missing"}`);
  io.out(`Enrolled:     ${state.enrolledAt}`);
  io.out(`Status:       ${s ? `${s.state} since ${s.since}${s.message ? `: ${s.message}` : ""}` : "unknown (not running?)"}`);
  return s?.state === "connected" ? 0 : 1;
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [command = "run", ...rest] = argv;
  try {
    switch (command) {
      case "version":
      case "--version":
        io.out(VERSION);
        return 0;
      case "help":
      case "--help":
      case "-h":
        io.out(USAGE);
        return 0;
      case "health": {
        // Only the data dir: a healthcheck must not fail on an enrollment setting.
        const s = new AgentStore(dataDir(io.env)).status();
        if (s?.state === "connected") return 0;
        io.err(s ? `${s.state}${s.message ? `: ${s.message}` : ""}` : "no status yet");
        return 1;
      }
      case "status":
        return status(io, new AgentStore(dataDir(io.env)));
      case "repin":
        if (rest.length > 1) break;
        return await repin(io, new AgentStore(dataDir(io.env)), rest[0]);
      case "enroll": {
        if (rest.length) break;
        const config = loadConfig(io.env);
        const store = new AgentStore(config.dataDir);
        if ((await enrollIfNew(config, store, io)) === "already") io.out("[agent] already enrolled with this token");
        return 0;
      }
      case "run": {
        if (rest.length) break;
        const config = loadConfig(io.env);
        return await run(io, config, new AgentStore(config.dataDir));
      }
      default:
        break;
    }
    io.err(USAGE);
    return EXIT_USAGE;
  } catch (error) {
    if (error instanceof ConfigError || error instanceof StateError) {
      io.err(`[agent] ${error.message}`);
      return EXIT_CONFIG;
    }
    if (error instanceof AgentConnectError) {
      io.err(`[agent] ${error.message}${error.seenPin ? ` (Rampart presents ${error.seenPin}: check it against RAMPART_PIN)` : ""}`);
      return 1;
    }
    io.err(`[agent] ${(error as Error).message}`);
    return 1;
  }
}
