import { z } from "zod";
import type { AgentView } from "./agents.ts";

export const ENVIRONMENT_TYPES = ["local", "agent"] as const;
export type EnvironmentType = (typeof ENVIRONMENT_TYPES)[number];

export const ENVIRONMENT_STATUSES = ["unknown", "online", "offline"] as const;
export type EnvironmentStatus = (typeof ENVIRONMENT_STATUSES)[number];

export type EndpointKind = "socket" | "tcp" | "agent";

/** Why a connection failed, safe to show anyone. Raw errors go to admins only. */
export const CONNECTION_ERROR_CODES = [
  "unreachable",
  "timeout",
  "permission_denied",
  "not_docker",
  /** An agent environment whose agent isn't connected. */
  "agent_offline",
  "unknown",
] as const;
export type ConnectionErrorCode = (typeof CONNECTION_ERROR_CODES)[number];

export const DEFAULT_DOCKER_SOCKET = "unix:///var/run/docker.sock";

const TCP_URL = /^tcp:\/\/([^/?#@\s]+):(\d{1,5})\/?$/;

/**
 * Normalise a Docker endpoint. Accepted for now (Phase 1, local only):
 * - `unix:///abs/path` or `/abs/path`  -> `unix:///abs/path`
 * - `tcp://host:port`                  -> `tcp://host:port` (no credentials, no TLS)
 * Returns null when the value isn't one of those.
 */
export function normalizeEndpoint(raw: string): string | null {
  const value = raw.trim();
  const path = value.startsWith("unix://") ? value.slice("unix://".length) : value;
  if (path.startsWith("/")) {
    if (path.includes("\0") || path.split("/").includes("..")) return null;
    return `unix://${path}`;
  }
  const tcp = TCP_URL.exec(value);
  if (tcp) {
    const port = Number(tcp[2]);
    if (port < 1 || port > 65_535) return null;
    return `tcp://${tcp[1]?.toLowerCase()}:${port}`;
  }
  return null;
}

export function endpointKind(endpoint: string, type: EnvironmentType = "local"): EndpointKind {
  if (type === "agent") return "agent";
  return endpoint.startsWith("unix://") ? "socket" : "tcp";
}

export const endpointSchema = z
  .string()
  .max(512)
  .transform((value, ctx) => {
    const normalized = normalizeEndpoint(value);
    if (!normalized) {
      ctx.addIssue({
        code: "custom",
        message: "Use a socket path (unix:///var/run/docker.sock) or tcp://host:port",
      });
      return z.NEVER;
    }
    return normalized;
  });

export const environmentNameSchema = z
  .string()
  .trim()
  .min(1, "Enter a name")
  .max(64, "Use at most 64 characters")
  .regex(/^[\w .-]+$/, "Use letters, numbers, spaces, dots, dashes and underscores");

export const createEnvironmentSchema = z.object({
  name: environmentNameSchema,
  endpoint: endpointSchema,
});
export type CreateEnvironmentInput = z.input<typeof createEnvironmentSchema>;

export const updateEnvironmentSchema = z
  .object({ name: environmentNameSchema, endpoint: endpointSchema })
  .partial()
  .refine((v) => v.name !== undefined || v.endpoint !== undefined, "Nothing to update");
export type UpdateEnvironmentInput = z.input<typeof updateEnvironmentSchema>;

export const deleteEnvironmentSchema = z.object({
  confirmName: z.string().max(64),
});

export const testConnectionSchema = z.object({ endpoint: endpointSchema });

/** Whitelisted host facts from `docker version` + `docker info`. Nothing else is exposed. */
export interface HostInfo {
  dockerVersion: string;
  apiVersion: string;
  os: string;
  osType: string;
  kernel: string;
  architecture: string;
  cpus: number;
  memoryBytes: number;
  containers: { total: number; running: number; paused: number; stopped: number };
  images: number;
}

export interface HealthSnapshot {
  status: Exclude<EnvironmentStatus, "unknown">;
  checkedAt: string;
  latencyMs: number | null;
  host: HostInfo | null;
  error: { code: ConnectionErrorCode; message?: string } | null;
}

export interface EnvironmentView {
  id: string;
  name: string;
  type: EnvironmentType;
  endpointKind: EndpointKind;
  /** Only present for users who can manage environments. */
  endpoint?: string;
  status: EnvironmentStatus;
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
  health: HealthSnapshot | null;
  /** Agent environments only: the agent's state and what it reports (mode and version are display only). */
  agent?: AgentView;
}
