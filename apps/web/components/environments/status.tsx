import type { EnvironmentStatus } from "@bulkhead/shared";
import { cn } from "@bulkhead/ui/lib/utils";
import { STATUS_LABEL } from "@/lib/environments";

const DOT: Record<EnvironmentStatus, string> = {
  online: "bg-status-running",
  offline: "bg-severity-critical",
  unknown: "bg-status-exited",
};

export function StatusDot({ status, className }: { status: EnvironmentStatus; className?: string }) {
  return <span aria-hidden="true" className={cn("inline-block size-2 shrink-0 rounded-full", DOT[status], className)} />;
}

/** Status is always a dot *and* a label: colour is never the only signal. */
export function EnvironmentStatusLabel({ status, className }: { status: EnvironmentStatus; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-sm text-muted-foreground", className)}>
      <StatusDot status={status} />
      {STATUS_LABEL[status]}
    </span>
  );
}
