import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentKey, generateEd25519, isPublicKey, isSpkiPin, publicKeyOfPem, type RampartTrust } from "@rampart/tunnel";
import { z } from "zod";

/** A fresh key pair (every enrollment gets its own), saved only once Rampart accepts it. */
export function generateKey(): AgentKey {
  return generateEd25519();
}

/**
 * What the agent keeps in its data dir (a volume), every file mode 600:
 *   agent-key    its Ed25519 private key: never leaves this host
 *   agent.json   the enrollment: Rampart's address, identity key and TLS trust
 *   status.json  connected or not, for the healthcheck (no secrets)
 */
export const KEY_FILE = "agent-key";
export const STATE_FILE = "agent.json";
export const STATUS_FILE = "status.json";

export class StateError extends Error {
  override name = "StateError";
}

const trustSchema = z.union([
  z.object({ pins: z.array(z.string().refine(isSpkiPin)).min(1).max(8) }),
  z.object({ system: z.literal(true) }),
]);

const stateSchema = z.object({
  version: z.literal(1),
  url: z.string(),
  environmentId: z.string().min(1).max(64),
  environmentName: z.string().max(64),
  identityPublicKey: z.string().refine(isPublicKey),
  trust: trustSchema,
  enrolledAt: z.string(),
  /** The id half of the token spent (never the secret): a different token means re-enroll. */
  tokenId: z.string(),
});
export type AgentState = z.infer<typeof stateSchema>;

export type AgentStatus =
  | { state: "starting" | "connecting" | "connected"; since: string; message?: string }
  | { state: "waiting"; since: string; message: string; retryAt: string }
  | { state: "not_enrolled"; since: string; message: string };

function writePrivate(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

export class AgentStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  #ensureDir(): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new StateError(`Can't create the data dir ${this.dir}: ${(error as Error).message}`);
    }
  }

  /**
   * Save a new enrollment: the key it registered, then the state. The key is
   * written first, and only once Rampart accepted it, so a failed enrollment
   * leaves the previous one working.
   */
  saveEnrollment(key: AgentKey, state: AgentState): void {
    this.#ensureDir();
    const parsed = stateSchema.parse(state);
    try {
      writePrivate(join(this.dir, KEY_FILE), key.privateKeyPem);
      writePrivate(join(this.dir, STATE_FILE), `${JSON.stringify(parsed, null, 2)}\n`);
    } catch (error) {
      throw new StateError(`Can't write the enrollment in ${this.dir} (${(error as Error).message}): is the volume writable by uid 1000?`);
    }
  }

  key(): AgentKey | null {
    const path = join(this.dir, KEY_FILE);
    if (!existsSync(path)) return null;
    try {
      const privateKeyPem = readFileSync(path, "utf8");
      return { privateKeyPem, publicKey: publicKeyOfPem(privateKeyPem) };
    } catch (error) {
      throw new StateError(`The agent key ${path} doesn't load: ${(error as Error).message}`);
    }
  }

  state(): AgentState | null {
    const path = join(this.dir, STATE_FILE);
    if (!existsSync(path)) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      throw new StateError(`${path} doesn't load: ${(error as Error).message}`);
    }
    const parsed = stateSchema.safeParse(raw);
    if (!parsed.success) throw new StateError(`${path} isn't a valid agent state: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    return parsed.data;
  }

  saveState(state: AgentState): void {
    this.#ensureDir();
    writePrivate(join(this.dir, STATE_FILE), `${JSON.stringify(stateSchema.parse(state), null, 2)}\n`);
  }

  /** New TLS pins from Rampart (signed, already verified) or `repin`. */
  savePins(pins: string[]): void {
    const state = this.state();
    if (!state) throw new StateError("Not enrolled: nothing to repin");
    const trust: RampartTrust = { pins };
    this.saveState({ ...state, trust });
  }

  status(): AgentStatus | null {
    try {
      return JSON.parse(readFileSync(join(this.dir, STATUS_FILE), "utf8")) as AgentStatus;
    } catch {
      return null;
    }
  }

  saveStatus(status: AgentStatus): void {
    try {
      this.#ensureDir();
      writePrivate(join(this.dir, STATUS_FILE), `${JSON.stringify(status)}\n`);
    } catch {
      // The healthcheck reports it; never stop the agent for this.
    }
  }
}
