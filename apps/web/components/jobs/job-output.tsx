"use client";

import type { JobInfo, JobMessage } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { ErrorText, WarningText } from "@rampart/ui/components/notice-text";
import { cn } from "@rampart/ui/lib/utils";
import { RotateCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { useAccessChangeHandler } from "@/lib/permissions";
import { CLOSE_REASON, wsUrl } from "@/lib/ws";

/** The server keeps 2000 lines per job; a little headroom for skipped markers. */
const MAX_LINES = 5000;

type Row = { id: number; text: string; skipped?: boolean };
type Conn = "connecting" | "live" | "done" | "closed";

export function duration(job: JobInfo) {
  if (!job.finishedAt) return null;
  const ms = Date.parse(job.finishedAt) - Date.parse(job.startedAt);
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/**
 * Follows a background job's output over a WebSocket: backlog first, then
 * live lines, until it finishes. `path` changes (a new job) reconnect.
 */
export function JobOutput({
  path,
  label,
  status,
  onFinished,
  className,
}: {
  /** WebSocket path, e.g. /ws/environments/:env/images/pulls/:job/output. */
  path: string;
  /** Accessible name of the log. */
  label: string;
  /** Renders the job's status (e.g. "Deploy done"). */
  status: (job: JobInfo) => React.ReactNode;
  onFinished?: (job: JobInfo) => void;
  className?: string;
}) {
  const onAccessChange = useAccessChangeHandler();
  const [rows, setRows] = useState<Row[]>([]);
  const [job, setJob] = useState<JobInfo | null>(null);
  const [conn, setConn] = useState<Conn>("connecting");
  const [closeMessage, setCloseMessage] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [follow, setFollow] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(0);
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;

  useEffect(() => {
    setRows([]);
    setJob(null);
    setConn("connecting");
    setCloseMessage(null);
    let finished = false;
    const ws = new WebSocket(wsUrl(path));
    const append = (incoming: Row[]) => setRows((current) => current.concat(incoming).slice(-MAX_LINES));
    ws.onopen = () => setConn("live");
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data)) as JobMessage;
      if (msg.type === "job") setJob(msg.job);
      else if (msg.type === "lines") append(msg.lines.map((text) => ({ id: nextId.current++, text })));
      else if (msg.type === "skipped")
        append([{ id: nextId.current++, text: `${msg.count} lines skipped (the connection fell behind)`, skipped: true }]);
      else if (msg.type === "finished") {
        finished = true;
        setJob(msg.job);
        setConn("done");
        onFinishedRef.current?.(msg.job);
      }
    };
    ws.onclose = (event) => {
      if (finished) return;
      setConn("closed");
      setCloseMessage(CLOSE_REASON[event.reason] ?? "Disconnected from the output stream.");
      onAccessChange(event.reason);
    };
    return () => ws.close();
  }, [path, attempt, onAccessChange]);

  // Follow the newest line unless the user scrolled up.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [rows, follow]);

  return (
    <div className={cn("flex min-h-0 flex-col", className)}>
      <div className="flex h-9 shrink-0 items-center gap-3 border-b border-row-divider px-4 text-xs text-muted-foreground">
        {job ? (
          <>
            {status(job)}
            {job.startedBy && <span>by {job.startedBy}</span>}
            <span>
              started <RelativeTime iso={job.startedAt} />
            </span>
            {duration(job) && <span className="tabular-nums">took {duration(job)}</span>}
            {job.exitCode !== null && job.status !== "succeeded" && <span className="font-mono">exit code {job.exitCode}</span>}
            {job.error && <ErrorText as="span" truncate>{job.error}</ErrorText>}
          </>
        ) : (
          <span>{conn === "connecting" ? "Connecting…" : ""}</span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-3">
          {conn === "live" && job?.status === "running" && (
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="size-2 rounded-full bg-status-running" />
              Live
            </span>
          )}
          {!follow && (
            <button type="button" className="underline-offset-2 hover:text-foreground hover:underline" onClick={() => setFollow(true)}>
              Jump to latest
            </button>
          )}
        </span>
      </div>
      {conn === "closed" && (
        <div className="flex h-9 shrink-0 items-center gap-3 border-b border-row-divider px-4 text-xs text-muted-foreground">
          <span>{closeMessage}</span>
          <Button variant="ghost" size="xs" onClick={() => setAttempt((a) => a + 1)}>
            <RotateCwIcon data-icon="inline-start" />
            Reconnect
          </Button>
        </div>
      )}
      <div
        ref={scrollRef}
        role="log"
        aria-live="off"
        aria-label={label}
        className="min-h-0 flex-1 overflow-auto py-2 font-mono text-xs leading-5"
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
        }}
      >
        {rows.map((r) => (
          <LogLine key={r.id} text={r.text} skipped={r.skipped} />
        ))}
        {conn === "done" && rows.length === 0 && <div className="px-4 text-muted-foreground">No output.</div>}
      </div>
    </div>
  );
}

/** One output line: commands muted, errors marked. Shared by live and kept output. */
export function LogLine({ text, skipped = false }: { text: string; skipped?: boolean | undefined }) {
  const line = "px-4 break-all whitespace-pre-wrap";
  if (skipped) return <WarningText as="div" className={line}>{text}</WarningText>;
  if (text.startsWith("error: ")) return <ErrorText as="div" className={line}>{text}</ErrorText>;
  return <div className={cn(line, text.startsWith("$ ") ? "text-muted-foreground" : "text-foreground")}>{text || "\u00a0"}</div>;
}
