import type { StackIssue, StackJob, StackStatus } from "@bulkhead/shared";
import { cn } from "@bulkhead/ui/lib/utils";
import { JOB_LABEL, STATUS_LABEL } from "@/lib/stacks";

const DOT: Record<StackStatus, string> = {
  running: "bg-status-running",
  partial: "bg-status-restarting",
  stopped: "bg-status-exited",
  down: "bg-status-exited",
  unknown: "bg-status-exited",
};

/** Dot + label: colour is never the only signal. */
export function StackStatusLabel({ status, className }: { status: StackStatus; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-sm whitespace-nowrap text-muted-foreground", className)}>
      <span aria-hidden="true" className={cn("inline-block size-2 shrink-0 rounded-full", DOT[status])} />
      {STATUS_LABEL[status]}
    </span>
  );
}

/** "Deploy running…", "Pull failed", … */
export function JobLabel({ job }: { job: StackJob }) {
  const verb = JOB_LABEL[job.kind];
  if (job.status === "running") return <span className="text-muted-foreground">{verb} running…</span>;
  if (job.status === "succeeded") return <span className="text-muted-foreground">{verb} done</span>;
  if (job.status === "interrupted") return <span className="text-severity-high">{verb} interrupted</span>;
  return <span className="text-severity-critical">{verb} failed</span>;
}

/** Validation problems, each with its line when known. */
export function IssueList({ issues }: { issues: StackIssue[] }) {
  if (!issues.length) return null;
  return (
    <ul role="alert" className="flex flex-col gap-1 border-b border-border bg-group-header px-4 py-2 text-xs">
      {issues.map((issue, i) => (
        <li key={i} className="flex gap-2">
          <span className="shrink-0 font-medium text-severity-critical">Error</span>
          {issue.line && <span className="shrink-0 font-mono text-muted-foreground">line {issue.line}</span>}
          <span className="text-foreground">{issue.message}</span>
        </li>
      ))}
    </ul>
  );
}

/** "API issues" from a 400 validation_failed: "Line 3: …" back to { line, message }. */
export function issuesFromApi(issues: { message: string }[] | undefined): StackIssue[] {
  return (issues ?? []).map((i) => {
    const m = /^Line (\d+): (.*)$/s.exec(i.message);
    return m ? { line: Number(m[1]), message: m[2] ?? i.message } : { message: i.message };
  });
}
