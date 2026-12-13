import type { Db } from "@rampart/db";
import { writeAudit } from "../audit/service.ts";
import { RampartIdentity } from "./identity.ts";
import { revokeAllAgents } from "./service.ts";

export const ROTATE_USAGE = `Usage: rotate-identity --yes

Replaces Rampart's identity key (the key agents check on every connection).
Use it if the key may have leaked (a lost backup, a compromised data volume).

Every agent is cut off: their keys are revoked, unused enrollment tokens are
deleted, and agents refuse the new identity. Each agent must be enrolled again
with a new token from Environments. A running Rampart picks the new key up by
itself and closes the agents' tunnels within 30 seconds.`;

export interface RotateResult {
  previous: string | null;
  current: string;
  agentsRevoked: number;
}

/**
 * Rotate Rampart's identity. Agents are revoked first: if the key can't be
 * written afterwards, they are cut off with the old identity still in place
 * (fails closed), and running the command again finishes the job.
 */
export function rotateIdentity(deps: { db: Db; dataDir: string; actor: string; osUser?: string; now?: Date }): RotateResult {
  const now = deps.now ?? new Date();
  const agentsRevoked = revokeAllAgents(deps.db, now);
  const { previous, current } = new RampartIdentity(deps.dataDir).rotate();
  writeAudit(
    deps.db,
    {
      action: "agents.identity_rotated",
      userId: null,
      targetType: null,
      targetRef: null,
      envId: null,
      ip: null,
      metadata: {
        actor: deps.actor,
        ...(deps.osUser ? { osUser: deps.osUser } : {}),
        previousFingerprint: previous,
        fingerprint: current,
        agentsRevoked,
        outcome: "success",
      },
    },
    now,
  );
  return { previous, current, agentsRevoked };
}
