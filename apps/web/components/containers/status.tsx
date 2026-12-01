import type { ContainerHealth, ContainerState } from "@bulkhead/shared";
import { cn } from "@bulkhead/ui/lib/utils";

const DOT: Record<ContainerState, string> = {
  running: "bg-status-running",
  restarting: "bg-status-restarting",
  paused: "bg-status-restarting",
  removing: "bg-status-restarting",
  created: "bg-status-exited",
  exited: "bg-status-exited",
  dead: "bg-status-exited",
};

const LABEL: Record<ContainerState, string> = {
  running: "Running",
  restarting: "Restarting",
  paused: "Paused",
  removing: "Removing",
  created: "Created",
  exited: "Exited",
  dead: "Dead",
};

/** State dot + label (colour is never the only signal), plus health when it matters. */
export function ContainerStateLabel({
  state,
  health,
  className,
}: {
  state: ContainerState;
  health?: ContainerHealth;
  className?: string;
}) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-sm whitespace-nowrap text-muted-foreground", className)}>
      <span aria-hidden="true" className={cn("inline-block size-2 shrink-0 rounded-full", DOT[state])} />
      {LABEL[state]}
      {health === "unhealthy" && <span className="text-severity-high">· Unhealthy</span>}
      {health === "starting" && <span>· Starting</span>}
    </span>
  );
}
