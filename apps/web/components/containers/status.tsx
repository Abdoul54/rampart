import type { ContainerAction, ContainerHealth, ContainerState } from "@rampart/shared";
import { cn } from "@rampart/ui/lib/utils";
import { StatusDot } from "@/components/status-dot";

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

/** An action sent from here and not answered yet: what the container is doing meanwhile. */
const TRANSIT: Record<ContainerAction, string> = {
  start: "Starting…",
  stop: "Stopping…",
  restart: "Restarting…",
  kill: "Killing…",
};

/** Changing right now: the dot pulses (motion.css, `.status-pulse`). Only these. */
const PULSE: ReadonlySet<ContainerState> = new Set(["restarting", "removing"]);

/**
 * State dot + label (colour is never the only signal), plus health when it matters.
 * `transit`: an action on its way (Stop can take 10 s). The label says what is
 * happening and the dot pulses until Docker reports the new state.
 */
export function ContainerStateLabel({
  state,
  health,
  transit = null,
  className,
}: {
  state: ContainerState;
  health?: ContainerHealth;
  transit?: ContainerAction | null;
  className?: string;
}) {
  const withHealth = health === "unhealthy" || health === "starting";
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-sm whitespace-nowrap text-muted-foreground", className)}>
      <StatusDot colour={transit ? "bg-status-restarting" : DOT[state]} changing={transit !== null || PULSE.has(state)} />
      {transit ? (
        TRANSIT[transit]
      ) : (
        <>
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
        </>
      )}
    </span>
  );
}
