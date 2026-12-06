"use client";

import type { StackJob, StackJobRecord } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Skeleton } from "@rampart/ui/components/skeleton";
import { cn } from "@rampart/ui/lib/utils";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { EmptyState } from "@/components/empty-state";
import { duration, JobOutput, LogLine } from "@/components/jobs/job-output";
import { RelativeTime } from "@/components/relative-time";
import { ApiRequestError } from "@/lib/api/errors";
import { stackJobLogQuery, stackJobsQuery, stackKeys } from "@/lib/stacks";
import { JobLabel } from "./status";

const LOG_HEIGHT = "h-[calc(100vh-15rem)] min-h-80";

/** "Dec 6, 2026, 12:32:44": the exact time, next to the relative one. */
function Timestamp({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={iso} suppressHydrationWarning className="tabular-nums">
      {new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })}
    </time>
  );
}

/**
 * The stack's recent operations and their output: the running one live, the
 * finished ones as kept (the last few per stack, scrubbed of the .env's
 * secrets, the end of long outputs). A failed deploy can be read here after
 * the job, a reload or a restart. `selected` comes from ?job= (audit rows
 * link here); null follows the latest.
 */
export function OutputTab({
  envId,
  stackId,
  lastJob,
  selected,
  onSelect,
  onDeploy,
}: {
  envId: string;
  stackId: string;
  lastJob: StackJob | null;
  selected: string | null;
  onSelect: (jobId: string | null) => void;
  /** Present when the user can deploy: the one action that fills an empty tab. */
  onDeploy?: (() => void) | undefined;
}) {
  const queryClient = useQueryClient();
  const kept = useQuery(stackJobsQuery(envId, stackId));
  const running = lastJob?.status === "running" ? lastJob : null;

  // A new operation takes the view, whatever was selected before.
  const runningId = running?.id ?? null;
  const followed = useRef(runningId);
  useEffect(() => {
    if (runningId === followed.current) return;
    followed.current = runningId;
    if (runningId && selected !== null) onSelect(null);
  }, [runningId, selected, onSelect]);

  const runs: StackJob[] = [...(running ? [running] : []), ...(kept.data ?? []).filter((j) => j.id !== running?.id)];
  const current = selected ?? runs[0]?.id ?? null;

  if (kept.isPending && !running) {
    return (
      <div role="status" className="flex flex-col gap-2 px-4 py-4">
        <span className="sr-only">Loading recent operations</span>
        {[40, 56, 32].map((w) => (
          <Skeleton key={w} className="h-3" style={{ width: `${w}%` }} />
        ))}
      </div>
    );
  }

  if (runs.length === 0 && !selected) {
    return (
      <EmptyState
        title="No operations yet"
        description="Deploys, pulls, stops and downs show their output here as they run. The last 10 are kept, failures included, so you can read what went wrong later."
        action={onDeploy ? { label: "Deploy", onClick: onDeploy } : undefined}
      />
    );
  }

  return (
    <div className={cn("flex min-h-0", LOG_HEIGHT)}>
      <nav aria-label="Recent operations" className="flex w-60 shrink-0 flex-col overflow-y-auto border-r border-border">
        <div className="flex h-9 shrink-0 items-center px-4 text-xs text-muted-foreground">Recent operations</div>
        <ul>
          {runs.map((job) => (
            <li key={job.id}>
              <button
                type="button"
                aria-current={job.id === current ? "true" : undefined}
                onClick={() => onSelect(job.id === runs[0]?.id ? null : job.id)}
                className={cn(
                  "flex h-10 touch:h-11 w-full items-center gap-2 border-b border-row-divider px-4 text-left text-xs outline-none focus-visible:bg-group-header",
                  job.id === current ? "bg-primary-subtle" : "hover:bg-group-header/60",
                )}
              >
                <span className="min-w-0 flex-1 truncate">
                  <JobLabel job={job} />
                </span>
                <span className="shrink-0 text-muted-foreground">
                  <RelativeTime iso={job.finishedAt ?? job.startedAt} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
      <div className="flex min-w-0 flex-1 flex-col">
        {current && current === running?.id ? (
          <JobOutput
            // Keyed by job so a new operation reconnects.
            key={current}
            path={`/ws/environments/${envId}/stacks/${stackId}/output`}
            label="Operation output"
            status={(job) => <JobLabel job={job as StackJob} />}
            onFinished={() => void queryClient.invalidateQueries({ queryKey: stackKeys.all(envId) })}
            className="min-h-0 flex-1"
          />
        ) : current ? (
          <KeptLog key={current} envId={envId} stackId={stackId} jobId={current} />
        ) : null}
      </div>
    </div>
  );
}

/** A finished operation's kept output, with when it ran and how it ended. */
function KeptLog({ envId, stackId, jobId }: { envId: string; stackId: string; jobId: string }) {
  const log = useQuery(stackJobLogQuery(envId, stackId, jobId));
  const [copied, setCopied] = useState(false);

  if (log.isPending) {
    return (
      <div role="status" className="flex flex-col gap-2 px-4 py-3">
        <span className="sr-only">Loading the operation&apos;s output</span>
        <Skeleton className="mb-2 h-3 w-1/2" />
        {[72, 64, 80, 48, 60].map((w, i) => (
          <Skeleton key={i} className="h-3" style={{ width: `${w}%` }} />
        ))}
      </div>
    );
  }
  if (log.isError) {
    const gone = log.error instanceof ApiRequestError && log.error.status === 404;
    return (
      <p className="px-4 py-6 text-sm text-muted-foreground">
        {gone
          ? "This operation's output wasn't kept: only the last 10 per stack are, and an operation cut short by a restart has none."
          : "Couldn't load this output. Try again in a moment."}
      </p>
    );
  }

  const { job, lines } = log.data;
  const copy = async () => {
    await navigator.clipboard.writeText(lines.join("\n"));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <KeptHeader job={job}>
        <Button variant="ghost" size="xs" onClick={() => void copy()} aria-label="Copy the output">
          {copied ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </KeptHeader>
      <div role="log" aria-label="Operation output" className="min-h-0 flex-1 overflow-auto py-2 font-mono text-xs leading-5">
        {job.droppedLines > 0 && <LogLine skipped text={`${job.droppedLines} earlier lines not kept (long outputs keep their end)`} />}
        {lines.map((text, i) => (
          <LogLine key={i} text={text} />
        ))}
        {lines.length === 0 && <div className="px-4 text-muted-foreground">No output.</div>}
        {job.status === "interrupted" && <LogLine skipped text="The output ends here: the operation was interrupted before it finished." />}
        {job.status === "running" && <LogLine skipped text="Still running: this is the output saved so far (every few seconds)." />}
      </div>
    </div>
  );
}

function KeptHeader({ job, children }: { job: StackJobRecord; children: React.ReactNode }) {
  return (
    <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-row-divider px-4 py-1.5 text-xs text-muted-foreground">
      <JobLabel job={job} />
      {job.exitCode !== null && job.status !== "succeeded" && <span className="font-mono">exit code {job.exitCode}</span>}
      <Timestamp iso={job.startedAt} />
      {job.startedBy && <span>by {job.startedBy}</span>}
      {duration(job) && <span className="tabular-nums">took {duration(job)}</span>}
      {job.error && <span className="min-w-0 truncate text-foreground">{job.error}</span>}
      <span className="ml-auto">{children}</span>
    </div>
  );
}
