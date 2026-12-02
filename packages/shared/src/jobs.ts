/**
 * Background operations (compose runs, image pulls). Requests return once a
 * job starts; its output is followed over a WebSocket and kept in memory only.
 */
export type JobStatus = "running" | "succeeded" | "failed" | "interrupted";

export interface JobInfo<K extends string = string> {
  id: string;
  kind: K;
  status: JobStatus;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  /** Who started it (display name). */
  startedBy: string | null;
  /** Short failure reason. */
  error: string | null;
}

export type JobMessage<J extends JobInfo = JobInfo> =
  | { type: "job"; job: J }
  | { type: "lines"; lines: string[] }
  | { type: "skipped"; count: number }
  | { type: "finished"; job: J };
