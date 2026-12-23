import type { StackIssue, StackJob, StackJobKind, StackStatus, StackValidation } from "@rampart/shared";
import { cn } from "@rampart/ui/lib/utils";
import { StatusDot } from "@/components/status-dot";
import { JOB_LABEL, STATUS_LABEL } from "@/lib/stacks";
import { ErrorText, WarningText } from "@rampart/ui/components/notice-text";

const DOT: Record<StackStatus, string> = {
  running: "bg-status-running",
  partial: "bg-status-restarting",
  stopped: "bg-status-exited",
  down: "bg-status-exited",
  unknown: "bg-status-exited",
};

/** What the stack is doing while one of its operations runs. */
const RUNNING_LABEL: Record<StackJobKind, string> = {
  deploy: "Deploying…",
  redeploy: "Redeploying…",
  pull: "Pulling images…",
  stop: "Stopping…",
  start: "Starting…",
  down: "Taking down…",
};

/**
 * Dot + label: colour is never the only signal. While an operation runs
 * (`job`), the label says which and the dot pulses, instead of showing
 * "Down" through a whole deploy; when it ends, the dot settles into the
 * stack's new state.
 */
export function StackStatusLabel({ status, job, className }: { status: StackStatus; job?: StackJob | null | undefined; className?: string }) {
  const running = job?.status === "running" ? job.kind : null;
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-sm whitespace-nowrap text-muted-foreground", className)}>
      <StatusDot colour={running ? "bg-status-restarting" : DOT[status]} changing={running !== null} />
      {running ? RUNNING_LABEL[running] : STATUS_LABEL[status]}
    </span>
  );
}

/** "Deploy running…", "Pull failed", … */
export function JobLabel({ job }: { job: StackJob }) {
  const verb = JOB_LABEL[job.kind];
  if (job.status === "running") return <span className="text-muted-foreground">{verb} running…</span>;
  if (job.status === "succeeded") return <span className="text-muted-foreground">{verb} done</span>;
  if (job.status === "interrupted") return <WarningText as="span">{verb} interrupted</WarningText>;
  return <ErrorText as="span">{verb} failed</ErrorText>;
}

/** Validation problems, each with its line when known. */
/** A validation result as shown: an error, or a warning (compose runs it, but it's likely a mistake). */
export type ShownIssue = StackIssue & { warning?: boolean };

/** What validate() shows: its issues, or the warnings of a valid file. */
export function shownIssues(result: StackValidation): ShownIssue[] {
  return result.ok ? result.warnings.map((w) => ({ ...w, warning: true })) : result.issues;
}

export function IssueList({ issues }: { issues: ShownIssue[] }) {
  if (!issues.length) return null;
  return (
    <ul role="alert" className="flex flex-col gap-1 border-b border-border bg-group-header px-4 py-2 text-xs">
      {issues.map((issue, i) => (
        <li key={i} className="flex gap-2">
          {issue.warning ? (
            <WarningText as="span" className="shrink-0 font-medium">Warning</WarningText>
          ) : (
            <ErrorText as="span" className="shrink-0 font-medium">Error</ErrorText>
          )}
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
