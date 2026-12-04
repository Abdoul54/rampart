import { z } from "zod";

/* Logs and terminal over WebSocket: the wire contract shared by API and web. */

const bool = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

export const LOG_TAIL_MAX = 10_000;

/** Query string of the logs socket. */
export const logStreamQuerySchema = z.object({
  tail: z.coerce.number().int().min(0).max(LOG_TAIL_MAX).default(500),
  follow: bool.default(true),
  /** Unix seconds or an ISO date. */
  since: z.string().max(40).optional(),
  timestamps: bool.default(false),
  stdout: bool.default(true),
  stderr: bool.default(true),
});
export type LogStreamQuery = z.infer<typeof logStreamQuerySchema>;

export const LOG_DOWNLOAD_MAX_LINES = 100_000;

export const logDownloadQuerySchema = z.object({
  tail: z.coerce.number().int().min(1).max(LOG_DOWNLOAD_MAX_LINES).default(LOG_DOWNLOAD_MAX_LINES),
  since: z.string().max(40).optional(),
  until: z.string().max(40).optional(),
  timestamps: bool.default(true),
  stdout: bool.default(true),
  stderr: bool.default(true),
});

export type LogStream = "stdout" | "stderr";

export interface LogLine {
  stream: LogStream;
  /** Docker timestamp (RFC 3339 nano) when timestamps were requested. */
  ts?: string;
  line: string;
  /** The line was longer than the cap and was cut. */
  truncated?: true;
}

/** Server -> client messages on the logs socket (JSON text frames). */
export type LogServerMessage =
  | { type: "lines"; lines: LogLine[] }
  | { type: "skipped"; count: number }
  | { type: "end" };

/** Allowlisted shells. The value never reaches a shell command line. */
export const EXEC_SHELLS = ["sh", "bash", "ash"] as const;
export type ExecShell = (typeof EXEC_SHELLS)[number];

/** Docker's User field: name or uid, optional group. */
export const execUserSchema = z
  .string()
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,31})?$/, "Use user, uid, user:group or uid:gid");

export const execQuerySchema = z.object({
  shell: z.enum(EXEC_SHELLS).default("sh"),
  user: execUserSchema.optional(),
  cols: z.coerce.number().int().min(10).max(500).default(80),
  rows: z.coerce.number().int().min(5).max(200).default(24),
});
export type ExecQuery = z.infer<typeof execQuerySchema>;

/** Client -> server control messages on the exec socket (JSON text frames). Input is binary. */
export const execClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("resize"), cols: z.number().int().min(10).max(500), rows: z.number().int().min(5).max(200) }),
  z.object({ type: z.literal("ping") }),
]);

export type ExecEndReason =
  | "client_closed"
  | "process_exited"
  | "idle_timeout"
  | "max_duration"
  | "session_revoked"
  | "permission_revoked"
  | "start_failed"
  /** Bulkhead received SIGTERM (stop, upgrade): the shell was killed cleanly. */
  | "api_shutdown"
  /** Found at startup: the previous process ended without closing the session. */
  | "api_restart";

/** Server -> client control messages on the exec socket (JSON text frames). Output is binary. */
export type ExecServerMessage =
  | {
      type: "ready";
      shell: ExecShell;
      user: string;
      privileged: boolean;
      root: boolean;
      idleTimeoutMs: number;
      maxDurationMs: number;
    }
  | { type: "warning"; reason: "idle" | "max_duration"; closesInMs: number }
  | { type: "ended"; reason: ExecEndReason; exitCode?: number | null; message?: string };

/** WebSocket close codes (4000-4999 are application-defined). */
export const WS_CLOSE = {
  normal: 1000,
  sessionRevoked: 4001,
  permissionRevoked: 4003,
  notFound: 4004,
  idleTimeout: 4008,
  maxDuration: 4009,
  startFailed: 4010,
  serverShutdown: 4012,
} as const;
