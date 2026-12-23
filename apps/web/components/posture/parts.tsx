"use client";

import { CRITICAL_GRADE_CAP, GRADE_BANDS, PENALTIES } from "@rampart/policy";
import type { Finding, FindingSeverity, FindingStatus, Grade, PostureSummary, ScoreSummary } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { RollingNumber } from "@rampart/ui/components/rolling-number";
import { Skeleton, SkeletonRows } from "@rampart/ui/components/skeleton";
import { cn } from "@rampart/ui/lib/utils";
import { FOCUS_ROW } from "@rampart/ui/lib/focus";
import { useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { SEVERITY_BG, SEVERITY_LABEL, SEVERITY_TEXT, STATUS_LABEL } from "@/lib/posture";

const SEVERITY_ORDER: FindingSeverity[] = ["critical", "high", "medium", "low"];

/** Severity is never colour alone: dot + label. */
export function SeverityLabel({ severity, className }: { severity: FindingSeverity; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs", className)}>
      <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", SEVERITY_BG[severity])} />
      <span className={SEVERITY_TEXT[severity]}>{SEVERITY_LABEL[severity]}</span>
    </span>
  );
}

export function StatusLabel({ status, until, className }: { status: FindingStatus; until?: string | null; className?: string }) {
  return (
    <span className={cn("text-xs", className, status === "open" ? "text-foreground" : status === "fixed" ? "text-status-running" : "text-muted-foreground")}>
      {STATUS_LABEL[status]}
      {status === "accepted" && until && (
        <span className="text-muted-foreground">
          {" "}
          until {new Date(until).toLocaleDateString()}
        </span>
      )}
    </span>
  );
}

const GRADE_TEXT: Record<Grade, string> = {
  A: "text-foreground",
  B: "text-foreground",
  C: "text-severity-medium",
  D: "text-severity-high",
  F: "text-severity-critical",
};

export function GradeBadge({ grade, className }: { grade: Grade; className?: string }) {
  return (
    <span
      aria-label={`Grade ${grade}`}
      className={cn("inline-flex size-6 items-center justify-center rounded-md border border-border-strong font-mono text-xs font-medium", GRADE_TEXT[grade], className)}
    >
      {grade}
    </span>
  );
}

/** The accent is reserved for this bar (and buttons / active state). */
export function ScoreBar({ score, className }: { score: number; className?: string }) {
  return (
    <span
      role="meter"
      aria-label="Score"
      aria-valuenow={score}
      aria-valuemin={0}
      aria-valuemax={100}
      className={cn("relative block h-1 overflow-hidden rounded-full bg-border", className)}
    >
      <span className="absolute inset-y-0 left-0 bg-primary" style={{ width: `${score}%` }} />
    </span>
  );
}

/** Open findings by severity, labelled. `rolling` for a summary strip (digits roll); rows stay static. */
export function CountsText({ counts, className, rolling = false }: { counts: Record<FindingSeverity, number>; className?: string; rolling?: boolean }) {
  const parts = SEVERITY_ORDER.filter((s) => counts[s] > 0);
  if (!parts.length) return <span className={cn("text-xs text-muted-foreground", className)}>No open findings</span>;
  return (
    <span className={cn("flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground", className)}>
      {parts.map((s) => (
        <span key={s} className="inline-flex items-center gap-1.5">
          {rolling ? (
            <RollingNumber value={counts[s]} className="font-medium text-foreground" />
          ) : (
            <span className="font-medium text-foreground tabular-nums">{counts[s]}</span>
          )}
          <SeverityLabel severity={s} />
        </span>
      ))}
    </span>
  );
}

/** Container or stack: score, grade, counts, in one line. */
export function ScoreLine({ score, label }: { score: ScoreSummary; label: string }) {
  return (
    <div className="flex h-11 items-center gap-4 border-b border-border px-4 text-xs text-muted-foreground">
      <span className="flex items-center gap-2">
        <span>{label}</span>
        <span className="font-mono text-sm font-medium text-foreground tabular-nums">{score.score}</span>
        <GradeBadge grade={score.grade} />
      </span>
      <ScoreBar score={score.score} className="w-24" />
      <CountsText counts={score.counts} />
      <span className="ml-auto">
        <HowCalculated />
      </span>
    </div>
  );
}

/** "How is this calculated?": the formula, and for an environment the live breakdown. */
export function HowCalculated({ summary }: { summary?: PostureSummary }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="link" size="sm" className="h-auto px-0 text-xs text-muted-foreground" onClick={() => setOpen(true)}>
        How is this calculated?
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>How the score is calculated</DialogTitle>
            <DialogDescription>Each container, or compose service, starts at 100 and loses points for every open finding.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4 text-sm">
            <div className="grid grid-cols-4 overflow-hidden rounded-md border border-border text-center">
              {SEVERITY_ORDER.map((s) => (
                <div key={s} className="flex flex-col gap-1 border-r border-border py-2 last:border-r-0">
                  <SeverityLabel severity={s} className="justify-center" />
                  <span className="font-mono text-sm text-foreground">−{PENALTIES[s]}</span>
                </div>
              ))}
            </div>
            <ul className="flex list-disc flex-col gap-1.5 pl-5 text-muted-foreground">
              <li>The score never goes below 0. Accepted, fixed and removed findings don't count.</li>
              <li>A stack's score is its services' open findings, counted together.</li>
              <li>
                The environment score is the <span className="text-foreground">average</span> of its containers and services, so one bad service
                doesn't zero a busy host. While a <span className="text-severity-critical">critical</span> finding is open, the grade can't be better than{" "}
                {CRITICAL_GRADE_CAP}.
              </li>
              <li>
                Grades:{" "}
                {GRADE_BANDS.map((b, i) => (
                  <span key={b.grade}>
                    {i > 0 && " · "}
                    <span className="font-mono text-foreground">{b.grade}</span> {b.min > 0 ? `≥ ${b.min}` : `< ${GRADE_BANDS[i - 1]?.min ?? 60}`}
                  </span>
                ))}
              </li>
            </ul>
            {summary && (
              <div className="flex flex-col gap-2">
                <p className="text-muted-foreground">
                  Now: the average of {summary.subjects.length} {summary.subjects.length === 1 ? "subject" : "subjects"} is{" "}
                  <span className="font-mono text-foreground">{summary.score}</span> ({summary.uncappedGrade})
                  {summary.cappedByCritical && <>, capped to {summary.grade} by {summary.counts.critical} open critical</>}.
                </p>
                {summary.subjects.length > 0 && (
                  <div className="max-h-56 overflow-y-auto rounded-md border border-border">
                    {summary.subjects.slice(0, 50).map((s) => (
                      <div key={s.subject} className="flex h-8 items-center gap-3 border-b border-border px-3 text-xs last:border-b-0">
                        <span className="min-w-0 flex-1 truncate font-mono text-foreground">{s.subject}</span>
                        <CountsText counts={s.counts} className="flex-nowrap" />
                        <span className="w-8 text-right font-mono text-foreground tabular-nums">{s.score}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** FindingRows' columns. Phone (below md): severity and title; the sheet has the rest. */
export function findingRowsGrid(showSubject: boolean) {
  return cn(
    showSubject ? "grid-cols-[5.5rem_minmax(0,2fr)_minmax(0,1fr)_7rem_6rem]" : "grid-cols-[5.5rem_minmax(0,2fr)_7rem_6rem]",
    "max-md:grid-cols-[5rem_minmax(0,1fr)]",
  );
}

/** ScoreLine and FindingRows while the findings load. */
export function FindingRowsSkeleton({ showSubject, label }: { showSubject: boolean; label: string }) {
  return (
    <div>
      <div aria-hidden="true" className="flex h-11 items-center gap-4 border-b border-border px-4">
        <Skeleton className="w-24" />
        <Skeleton className="w-24" />
        <Skeleton className="w-32 max-md:hidden" />
      </div>
      <SkeletonRows label={label} rows={3} columns={showSubject ? 5 : 4} gridClassName={findingRowsGrid(showSubject)} narrowColumns={2} />
    </div>
  );
}

/** Dense 40px rows of findings: severity, rule, subject, status, since. */
export function FindingRows({
  findings,
  onOpen,
  showSubject = true,
  empty,
}: {
  findings: Finding[];
  onOpen: (f: Finding) => void;
  showSubject?: boolean;
  empty: string;
}) {
  if (!findings.length) return <p className="px-4 py-6 text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul aria-label="Findings">
      {findings.map((f) => (
        <li key={f.id}>
          <button
            type="button"
            onClick={() => onOpen(f)}
            className={cn(
              "grid h-10 touch:h-11 w-full items-center gap-3 border-b border-row-divider px-4 text-left text-sm hover:bg-group-header",
              FOCUS_ROW,
              findingRowsGrid(showSubject),
            )}
          >
            <SeverityLabel severity={f.severity} />
            <span className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 font-mono text-xs text-muted-foreground max-md:hidden">{f.ruleId}</span>
              <span className="truncate text-foreground">{f.title}</span>
              {f.violatesPolicy && <span className="shrink-0 max-md:hidden text-xs text-foreground" title="Flagged: running containers are never stopped">· blocks under {f.violatesPolicy}</span>}
              {f.exception && <span className="shrink-0 max-md:hidden text-xs text-muted-foreground">· {f.exempt ? "exempt: verified documented exception" : "documented exception"}</span>}
              {f.awaitingScan && <span className="shrink-0 max-md:hidden text-xs text-muted-foreground" title="The container now runs an image that isn't scanned yet: this finding keeps its status until the scan finishes">· awaiting scan</span>}
            </span>
            {showSubject && <span className="truncate font-mono text-xs text-muted-foreground max-md:hidden">{f.subject}</span>}
            <StatusLabel status={f.status} className="max-md:hidden" />
            <span className="text-xs text-muted-foreground max-md:hidden">
              <RelativeTime iso={f.statusChangedAt} />
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
