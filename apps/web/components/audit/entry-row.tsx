"use client";

import type { AuditEntryView, AuditOutcome } from "@rampart/shared";
import { Tooltip, TooltipContent, TooltipTrigger } from "@rampart/ui/components/tooltip";
import { cn } from "@rampart/ui/lib/utils";
import { FOCUS_ROW } from "@rampart/ui/lib/focus";
import { TriangleAlertIcon } from "lucide-react";
import Link from "next/link";
import { RelativeTime } from "@/components/relative-time";
import { actorLabel, auditJobLogHref, OUTCOME_LABEL, targetLabel } from "@/lib/audit";
import { useCan } from "@/lib/permissions";

/**
 * "Log": the kept output of the stack job this row records (deploys and
 * their stacks.job_finished). Only for whoever can read job output there.
 */
export function JobLogLink({ entry, className }: { entry: AuditEntryView; className?: string }) {
  const href = auditJobLogHref(entry);
  const canRead = useCan("stacks:operate", entry.envId);
  if (!href || !canRead) return null;
  return (
    <Link
      href={href}
      // Inside a clickable row: open the log, not the entry.
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      className={cn("shrink-0 rounded-sm text-xs text-foreground underline decoration-primary underline-offset-4 outline-none hover:decoration-2 focus-visible:ring-2 focus-visible:ring-ring", className)}
    >
      {entry.action === "stacks.job_finished" ? "Output" : "Log"}
    </Link>
  );
}

const DOT: Record<AuditOutcome, string> = {
  success: "bg-status-running",
  denied: "bg-warning",
  error: "bg-error",
};

export function OutcomeLabel({ outcome }: { outcome: AuditOutcome }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-sm whitespace-nowrap text-muted-foreground">
      <span aria-hidden="true" className={cn("inline-block size-2 shrink-0 rounded-full", DOT[outcome])} />
      {OUTCOME_LABEL[outcome]}
    </span>
  );
}

/** Flood-cap rows: say plainly how many unauthenticated failures were folded in. */
export function DroppedNote({ dropped }: { dropped: number }) {
  if (dropped <= 0) return null;
  return (
    <Tooltip>
      <TooltipTrigger render={<span />} className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-group-header px-1.5 text-xs text-warning">
        <TriangleAlertIcon aria-hidden="true" className="size-3" />+{dropped} dropped
      </TooltipTrigger>
      <TooltipContent>
        {dropped} more unauthenticated failures from this source were not recorded one by one (flood cap: one row
        per source per minute).
      </TooltipContent>
    </Tooltip>
  );
}

export const AUDIT_GRID = "grid-cols-[6.5rem_minmax(8rem,0.9fr)_minmax(12rem,1.3fr)_minmax(8rem,1fr)_8rem_6rem]";
const COMPACT_GRID = "grid-cols-[6.5rem_minmax(7rem,0.8fr)_minmax(10rem,1.4fr)_6rem]";
/** Phone (below md): actor, action and outcome; tapping the row opens the entry with the rest. */
export const AUDIT_NARROW_GRID = "max-md:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)_5.5rem]";
const WIDE = "max-md:hidden";

/** One 40px audit row. `compact` drops the environment column (embedded panels). */
export function AuditEntryRow({
  entry,
  onOpen,
  compact = false,
  previous = false,
  active = false,
  enter,
}: {
  entry: AuditEntryView;
  onOpen: (entry: AuditEntryView) => void;
  compact?: boolean;
  /** Row belongs to an older container with the same name (compose recreate). */
  previous?: boolean;
  active?: boolean;
  /** The list's first-load stagger for this row (useRowStagger). */
  enter?: { className?: string; style?: React.CSSProperties };
}) {
  const target = targetLabel(entry);
  return (
    <div
      role="row"
      tabIndex={0}
      onClick={() => onOpen(entry)}
      onKeyDown={(e) => {
        if (e.key === "Enter") onOpen(entry);
      }}
      style={enter?.style}
      className={cn(
        "grid h-10 touch:h-11 cursor-pointer items-center gap-3 border-b border-row-divider px-4 text-sm",
        FOCUS_ROW,
        compact ? COMPACT_GRID : AUDIT_GRID,
        AUDIT_NARROW_GRID,
        enter?.className,
        active ? "bg-primary-subtle" : "hover:bg-group-header/60",
      )}
    >
      <span role="gridcell" className={cn("truncate text-xs text-muted-foreground", WIDE)}>
        <RelativeTime iso={entry.createdAt} />
      </span>
      <span role="gridcell" className={cn("truncate", entry.actor.kind === "anonymous" ? "text-muted-foreground" : "text-foreground")}>
        {actorLabel(entry.actor)}
      </span>
      <span role="gridcell" className="flex min-w-0 items-center gap-2">
        <span className="truncate font-mono text-xs text-foreground">{entry.action}</span>
        <span className="contents max-md:hidden">
          <DroppedNote dropped={entry.dropped} />
          {previous && <span className="shrink-0 text-xs text-muted-foreground">previous container</span>}
          <JobLogLink entry={entry} />
        </span>
      </span>
      {!compact && (
        <>
          <span role="gridcell" className={cn("truncate font-mono text-xs text-muted-foreground", WIDE)}>
            {target ?? "—"}
          </span>
          <span role="gridcell" className={cn("truncate text-muted-foreground", WIDE)}>
            {entry.envName ?? (entry.envId ? entry.envId.slice(0, 8) : "—")}
          </span>
        </>
      )}
      <span role="gridcell">
        <OutcomeLabel outcome={entry.outcome} />
      </span>
    </div>
  );
}

export function AuditHeaderRow({ compact = false }: { compact?: boolean }) {
  const cols = compact ? ["Time", "Actor", "Action", "Outcome"] : ["Time", "Actor", "Action", "Target", "Environment", "Outcome"];
  const phone = new Set(["Actor", "Action", "Outcome"]);
  return (
    <div
      role="row"
      className={cn(
        "sticky top-0 z-10 grid h-8 touch:h-11 items-center gap-3 border-b border-border material-bar px-4 text-xs text-muted-foreground",
        compact ? COMPACT_GRID : AUDIT_GRID,
        AUDIT_NARROW_GRID,
      )}
    >
      {cols.map((c) => (
        <span key={c} role="columnheader" className={phone.has(c) ? undefined : WIDE}>
          {c}
        </span>
      ))}
    </div>
  );
}
