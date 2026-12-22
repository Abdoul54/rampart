import { AGENT_MODES, type AgentMode, type DockerTarget, isSpkiPin, parseEnrollmentToken, type RampartTrust } from "@rampart/tunnel";

/**
 * The agent's settings, from its environment. Only enrollment needs Rampart's
 * address, pins, identity and token (the command Rampart shows sets them);
 * after that they live in the data dir (state.ts), and the token is spent.
 *
 *   RAMPART_URL            https://host:port where the agent reaches Rampart
 *   RAMPART_ENROLL_TOKEN   one-time enrollment token (rpa_…), used once
 *   RAMPART_PIN            Rampart's TLS public-key pin(s), comma-separated (sha256/…)
 *   RAMPART_CA=system      instead of pins: trust the system CAs (Rampart behind a reverse proxy)
 *   RAMPART_IDENTITY       Rampart's identity fingerprint (SHA256:…), checked at enrollment
 *   RAMPART_AGENT_MODE     full (default) or read-only, enforced by the agent itself
 *   DOCKER_HOST            unix:///var/run/docker.sock (default) or tcp://host:port
 *   RAMPART_AGENT_DATA     the agent's key and state (default /data)
 */
export class ConfigError extends Error {
  override name = "ConfigError";
}

export interface EnrollSettings {
  url: string;
  token: string;
  tokenId: string;
  trust: RampartTrust;
  identityFingerprint: string;
}

export interface AgentConfig {
  dataDir: string;
  mode: AgentMode;
  docker: DockerTarget;
  /** Set when the environment carries an enrollment token. */
  enroll: EnrollSettings | null;
}

type Env = Record<string, string | undefined>;

export function parseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConfigError(`RAMPART_URL isn't a URL: ${JSON.stringify(raw)}`);
  }
  if (url.protocol !== "https:") throw new ConfigError("RAMPART_URL must start with https:// (agents only speak TLS)");
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new ConfigError("RAMPART_URL must be https://host[:port], with nothing after the port");
  }
  return url.origin;
}

export function parseDockerHost(raw: string | undefined): DockerTarget {
  const value = raw?.trim() || "unix:///var/run/docker.sock";
  if (value.startsWith("unix://")) {
    const socketPath = value.slice("unix://".length);
    if (!socketPath.startsWith("/")) throw new ConfigError(`DOCKER_HOST must be unix:///absolute/path or tcp://host:port (got ${value})`);
    return { socketPath };
  }
  const tcp = /^tcp:\/\/([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(value);
  if (tcp) {
    const port = Number(tcp[2]);
    if (port < 1 || port > 65_535) throw new ConfigError(`DOCKER_HOST has an invalid port: ${value}`);
    return { host: (tcp[1] ?? "").replace(/^\[(.*)\]$/, "$1"), port };
  }
  throw new ConfigError(`DOCKER_HOST must be unix:///absolute/path or tcp://host:port (got ${value})`);
}

export function parseMode(raw: string | undefined): AgentMode {
  const value = (raw?.trim() || "full").toLowerCase();
  if (!(AGENT_MODES as readonly string[]).includes(value)) throw new ConfigError(`RAMPART_AGENT_MODE must be ${AGENT_MODES.join(" or ")} (got ${raw})`);
  return value as AgentMode;
}

export function parseTrust(env: Env): RampartTrust {
  const ca = env.RAMPART_CA?.trim();
  const pins = (env.RAMPART_PIN ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (ca && pins.length) throw new ConfigError("Set RAMPART_PIN or RAMPART_CA=system, not both");
  if (ca) {
    if (ca !== "system") throw new ConfigError(`RAMPART_CA can only be "system" (got ${ca})`);
    return { system: true };
  }
  if (!pins.length) throw new ConfigError("RAMPART_PIN is required to enroll (or RAMPART_CA=system behind a reverse proxy with a trusted certificate)");
  const bad = pins.find((p) => !isSpkiPin(p));
  if (bad) throw new ConfigError(`RAMPART_PIN entries look like sha256/<base64>: ${JSON.stringify(bad)} isn't one`);
  if (pins.length > 8) throw new ConfigError("RAMPART_PIN takes at most 8 pins");
  return { pins };
}

export function parseEnroll(env: Env): EnrollSettings | null {
  const token = env.RAMPART_ENROLL_TOKEN?.trim();
  if (!token) return null;
  const parsed = parseEnrollmentToken(token);
  // Never echo the token: it may be a real one with a typo.
  if (!parsed) throw new ConfigError("RAMPART_ENROLL_TOKEN isn't an enrollment token (rpa_…): copy it again from Rampart");
  if (!env.RAMPART_URL) throw new ConfigError("RAMPART_URL is required to enroll");
  const identity = env.RAMPART_IDENTITY?.trim() ?? "";
  if (!/^SHA256:[A-Za-z0-9_-]{43}$/.test(identity)) throw new ConfigError("RAMPART_IDENTITY (Rampart's identity, SHA256:…) is required to enroll: copy it from the command Rampart shows");
  return { url: parseUrl(env.RAMPART_URL), token, tokenId: parsed.id, trust: parseTrust(env), identityFingerprint: identity };
}

export function loadConfig(env: Env = process.env): AgentConfig {
  return {
    dataDir: env.RAMPART_AGENT_DATA?.trim() || "/data",
    mode: parseMode(env.RAMPART_AGENT_MODE),
    docker: parseDockerHost(env.DOCKER_HOST),
    enroll: parseEnroll(env),
  };
}
