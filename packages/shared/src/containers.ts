import { z } from "zod";

/** Docker container ids (hex) or names. */
export const containerRefSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/, "Invalid container id or name");

export type ContainerState = "created" | "running" | "paused" | "restarting" | "removing" | "exited" | "dead";
export type ContainerHealth = "healthy" | "unhealthy" | "starting" | null;

export interface PortMapping {
  ip: string | null;
  privatePort: number;
  publicPort: number | null;
  type: string;
}

/** One row of the container list. Live from Docker, never stored. */
export interface ContainerSummary {
  id: string;
  name: string;
  image: string;
  imageId: string;
  state: ContainerState;
  /** Docker's own status text, e.g. "Up 3 hours (healthy)", "Exited (0) 2 days ago". */
  status: string;
  created: string;
  ports: PortMapping[];
  /** Compose project (com.docker.compose.project), if any. */
  stack: string | null;
  /** Compose service (com.docker.compose.service), if any. */
  service: string | null;
  health: ContainerHealth;
  /** Rampart's own container: lifecycle actions need `force`. */
  isSelf: boolean;
  /**
   * This agent environment's own agent: stopping, restarting or removing it
   * disconnects the environment (stop/restart/kill need `force`, remove the
   * environment's name as `confirmName`).
   */
  isAgent: boolean;
}

/** A value shown to users; `redacted` means part or all of it was masked. */
export interface RedactableValue {
  value: string;
  redacted: boolean;
}

export interface ContainerDetail {
  id: string;
  name: string;
  image: string;
  imageId: string;
  created: string;
  stack: string | null;
  isSelf: boolean;
  /** See ContainerSummary.isAgent. */
  isAgent: boolean;
  state: {
    status: ContainerState;
    startedAt: string | null;
    finishedAt: string | null;
    exitCode: number | null;
    oomKilled: boolean;
    restartCount: number;
    health: { status: Exclude<ContainerHealth, null>; failingStreak: number } | null;
  };
  ports: PortMapping[];
  mounts: { type: string; source: string; destination: string; name: string | null; readOnly: boolean }[];
  networks: { name: string; ipAddress: string | null; gateway: string | null; aliases: string[] }[];
  restartPolicy: { name: string; maxRetries: number };
  resources: { memoryBytes: number; nanoCpus: number; cpuShares: number; pidsLimit: number | null };
  user: string;
  privileged: boolean;
  readOnlyRootfs: boolean;
  command: RedactableValue[];
  entrypoint: RedactableValue[];
  env: (RedactableValue & { name: string })[];
  labels: (RedactableValue & { key: string })[];
  /** Full `docker inspect` output with secrets redacted. */
  inspect: Record<string, unknown>;
}

/** Lightweight per-container stats for the list (one-shot samples). */
export interface ContainerStatsLite {
  /** null until a second sample exists to diff against. */
  cpuPercent: number | null;
  memoryUsed: number;
  memoryLimit: number;
}

export interface ContainerStats extends ContainerStatsLite {
  networkRx: number;
  networkTx: number;
  blockRead: number;
  blockWrite: number;
  pids: number;
  sampledAt: string;
}

export const containerActionSchema = z.object({
  /** Required to act on Rampart's own container, or on an agent environment's own agent. */
  force: z.boolean().optional(),
});

export const removeContainerSchema = z.object({
  /** The container's name; for an agent environment's own agent, the environment's name. */
  confirmName: z.string().max(256),
  /** Kill first if running. */
  force: z.boolean().optional(),
  /** Docker's `v`: removes the container's anonymous volumes only, never named volumes. */
  removeVolumes: z.boolean().optional(),
});

export const revealEnvSchema = z.object({
  name: z.string().min(1).max(256),
});

export const CONTAINER_ACTIONS = ["start", "stop", "restart", "kill"] as const;
export type ContainerAction = (typeof CONTAINER_ACTIONS)[number];

/** Label Rampart sets on its own container. */
export const SELF_LABEL = "rampart.self";
/** Which of Rampart's images a `rampart.self` container runs: app, socket-proxy or agent. */
export const COMPONENT_LABEL = "rampart.component";
