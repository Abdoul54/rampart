"use client";

import type { StackJob, StackJobMessage } from "@bulkhead/shared";
import { Button } from "@bulkhead/ui/components/button";
import { useQueryClient } from "@tanstack/react-query";
import { RotateCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { stackKeys } from "@/lib/stacks";
import { CLOSE_REASON, wsUrl } from "@/lib/ws";
import { JobLabel } from "./status";

/** The server keeps 2000 lines per job; a little headroom for skipped markers. */
const MAX_LINES = 5000;

type Row = { id: number; text: string; skipped?: boolean };
type Conn = "connecting" | "live" | "done" | "closed";

function duration(job: StackJob) {
  if (!job.finishedAt) return null;
  const ms = Date.parse(job.finishedAt) - Date.parse(job.startedAt);
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/**
 * Follows the latest job's output. Output lives only in the API's memory (it
 * can hold secrets from the compose file), so after a restart there is none.
 */
export function OutputTab({ envId, stackId, jobId }: { envId: string; stackId: string; jobId: string | null }) {
  const queryClient = useQueryClient();
  const [rows, setRows] = useState<Row[]>([]);
  const [job, setJob] = useState<StackJob | null>(null);
  const [conn, setConn] = useState<Conn>("connecting");
  const [closeMessage, setCloseMessage] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [follow, setFollow] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(0);

  useEffect(() => {
    if (!jobId) return;
    setRows([]);
    setJob(null);
    setConn("connecting");
    setCloseMessage(null);
    let finished = false;
    const ws = new WebSocket(wsUrl(`/ws/environments/${envId}/stacks/${stackId}/output`));
    const append = (incoming: Row[]) => setRows((current) => current.concat(incoming).slice(-MAX_LINES));
    ws.onopen = () => setConn("live");
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data)) as StackJobMessage;
      if (msg.type === "job") setJob(msg.job);
      else if (msg.type === "lines") append(msg.lines.map((text) => ({ id: nextId.current++, text })));
      else if (msg.type === "skipped")
        append([{ id: nextId.current++, text: `${msg.count} lines skipped (the connection fell behind)`, skipped: true }]);
      else if (msg.type === "finished") {
        finished = true;
        setJob(msg.job);
        setConn("done");
        void queryClient.invalidateQueries({ queryKey: stackKeys.all(envId) });
      }
    };
    ws.onclose = (event) => {
      if (finished) return;
      setConn("closed");
      setCloseMessage(CLOSE_REASON[event.reason] ?? "Disconnected from the output stream.");
    };
    return () => ws.close();
  }, [envId, stackId, jobId, attempt, queryClient]);

  // Follow the newest line unless the user scrolled up.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [rows, follow]);

  if (!jobId) {
    return (
      <p className="px-4 py-6 text-sm text-muted-foreground">
        No operation has run since Bulkhead started. Output is kept in memory only, for the latest operation.
      </p>
    );
  }

  return (
    <div className="flex h-[calc(100vh-15rem)] min-h-80 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-3 border-b border-border px-4 text-xs text-muted-foreground">
        {job ? (
          <>
            <JobLabel job={job} />
            {job.startedBy && <span>by {job.startedBy}</span>}
            <span>
              started <RelativeTime iso={job.startedAt} />
            </span>
            {duration(job) && <span className="tabular-nums">took {duration(job)}</span>}
            {job.exitCode !== null && job.status !== "succeeded" && <span className="font-mono">exit code {job.exitCode}</span>}
            {job.error && <span className="text-severity-critical">{job.error}</span>}
          </>
        ) : (
          <span>{conn === "connecting" ? "Connecting…" : ""}</span>
        )}
        <span className="ml-auto flex items-center gap-3">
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
        <div className="flex h-9 shrink-0 items-center gap-3 border-b border-border px-4 text-xs text-muted-foreground">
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
        aria-label="Operation output"
        className="min-h-0 flex-1 overflow-auto py-2 font-mono text-xs leading-5"
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
        }}
      >
        {rows.map((r) =>
          r.skipped ? (
            <div key={r.id} className="px-4 text-severity-medium">
              {r.text}
            </div>
          ) : (
            <div key={r.id} className={r.text.startsWith("$ ") ? "px-4 whitespace-pre-wrap break-all text-muted-foreground" : "px-4 whitespace-pre-wrap break-all text-foreground"}>
              {r.text || " "}
            </div>
          ),
        )}
        {conn === "done" && rows.length === 0 && <div className="px-4 text-muted-foreground">No output.</div>}
      </div>
    </div>
  );
}
