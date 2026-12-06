import type { ContainerHealth, ContainerState } from "@rampart/shared";
import { cn } from "@rampart/ui/lib/utils";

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

/** Changing right now: the dot pulses (motion.css, `.status-pulse`). Only these. */
const PULSE: ReadonlySet<ContainerState> = new Set(["restarting", "removing"]);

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
  const withHealth = health === "unhealthy" || health === "starting";
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-sm whitespace-nowrap text-muted-foreground", className)}>
      <span aria-hidden="true" className={cn("inline-block size-2 shrink-0 rounded-full", DOT[state], PULSE.has(state) && "status-pulse")} />
      {/* On a phone the health stands in for the state, so the label fits its column. */}
      <span className={cn(withHealth && "max-md:hidden")}>{LABEL[state]}</span>
      {health === "unhealthy" && (
        <span className="text-severity-high">
          <span className="max-md:hidden">· </span>Unhealthy
        </span>
      )}
      {health === "starting" && (
        <span>
          <span className="max-md:hidden">· </span>Starting
        </span>
      )}
    </span>
  );
}
