"use client";

import { Button } from "@rampart/ui/components/button";
import { MotionLayoutProvider } from "@rampart/ui/components/motion-provider";
import { springIsland } from "@rampart/ui/lib/motion";
import { cn } from "@rampart/ui/lib/utils";
import { CheckIcon, ListChecksIcon, Loader2Icon, SquareTerminalIcon, XIcon } from "lucide-react";
import { AnimatePresence, m, useReducedMotion } from "motion/react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { useBulk } from "@/components/bulk/provider";
import { JobOutput } from "@/components/jobs/job-output";
import { type Activity, type ActivityState, useActivities } from "@/lib/activity";

/*
 * The Activity island: long-running work (pulls, deploys, scans, the
 * vulnerability DB) shrinks into a pill at the bottom of the sidebar that
 * changes shape to show what is happening, and grows out into a panel with
 * the live output when clicked. It follows you across pages, so leaving a
 * page never means losing track of a job.
 *
 * Non-modal (no scrim): it sits beside the work, like a parallel panel.
 * Layout animation (domMax, loaded lazily for this and the sidebar only).
 */

/**
 * A transform to animate, or none under prefers-reduced-motion (fades stay,
 * movement goes). MotionConfig's reducedMotion="user" only skips transform
 * values (x, y, scale…), not a `transform` string like these.
 */
function useMove() {
  const reduce = useReducedMotion();
  return (transform: string) => (reduce ? {} : { transform });
}

const JOB_STATE_LABEL: Record<string, string> = { running: "Running", succeeded: "Done", failed: "Failed", interrupted: "Interrupted" };

function Glyph({ state, className }: { state: ActivityState; className?: string }) {
  const move = useMove();
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      <m.span
        key={state}
        initial={{ opacity: 0, ...move("scale(0.6)") }}
        animate={{ opacity: 1, ...move("scale(1)") }}
        exit={{ opacity: 0, ...move("scale(0.6)") }}
        transition={springIsland}
        aria-hidden="true"
        className={cn("flex size-4 shrink-0 items-center justify-center [&_svg]:size-3.5", className)}
      >
        {state === "running" && <Loader2Icon className="animate-spin text-primary" />}
        {state === "succeeded" && <CheckIcon className="text-status-running" />}
        {state === "failed" && <XIcon className="text-destructive" />}
      </m.span>
    </AnimatePresence>
  );
}

/** "Pulling nginx:1.27": the verb in text, the technical name in mono. */
function Phrase({ a, pill = false }: { a: Activity; pill?: boolean }) {
  return (
    <>
      <span className="text-foreground">{pill ? (a.short ?? a.verb) : a.verb}</span>
      {a.target && <span className="font-mono text-muted-foreground"> {a.target}</span>}
    </>
  );
}

const phraseText = (a: Activity) => [a.verb, a.target, a.detail].filter(Boolean).join(" ");

export function ActivityIsland({ fallbackEnvId }: { fallbackEnvId?: string }) {
  const params = useParams<{ envId?: string }>();
  const envId = params.envId ?? fallbackEnvId ?? null;
  const [open, setOpen] = useState(false);
  const move = useMove();
  const bulk = useBulk();
  const { running, recent } = useActivities(envId, { hold: open });
  const items = [...recent, ...running];
  // The pill leads with what just happened (the "done" moment), else what is running.
  const lead = recent[0] ?? running[0] ?? null;

  const [selected, setSelected] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const panelId = useId();

  const visible = lead !== null;
  if (!visible && open) setOpen(false);

  // On a phone the pill floats over the bottom of the page: the page keeps room for it (globals.css).
  useEffect(() => {
    if (!visible) return;
    document.documentElement.dataset.island = "";
    return () => {
      delete document.documentElement.dataset.island;
    };
  }, [visible]);

  // Focus follows the surface: into the panel on open, back to the pill on close.
  useEffect(() => {
    if (open) closeRef.current?.focus();
    else if (wasOpen.current) pillRef.current?.focus();
    wasOpen.current = open;
  }, [open]);

  // Escape or a click elsewhere closes it.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // One Escape, one thing closed: a list behind keeps its selection.
      e.preventDefault();
      setOpen(false);
    };
    const onDown = (e: PointerEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open]);

  const withOutput = items.filter((a) => a.output);
  const shown = withOutput.find((a) => a.key === selected) ?? withOutput.find((a) => a.state === "running") ?? withOutput[0] ?? null;

  return (
    <MotionLayoutProvider>
      {/* Announced once per finished job; always mounted so screen readers catch it. */}
      <span role="status" className="sr-only">
        {recent[0] ? phraseText(recent[0]) : ""}
      </span>
      <AnimatePresence initial={false}>
        {visible && (
          <m.div
            key="island"
            // Grows out of the sidebar's bottom edge and leaves the same way.
            initial={{ opacity: 0, ...move("translateY(8px) scale(0.92)") }}
            animate={{ opacity: 1, ...move("translateY(0px) scale(1)") }}
            exit={{ opacity: 0, ...move("translateY(8px) scale(0.92)") }}
            transition={springIsland}
            // z-40 here, not on the panel: this wrapper's transform makes it the
            // stacking context, and the panel overhangs the main area.
            className="relative z-40 h-9 shrink-0 origin-bottom touch:h-11"
          >
            <m.div
              ref={panelRef}
              layout
              transition={springIsland}
              style={{ borderRadius: open ? 12 : 18 }}
              className={cn(
                "glass-overlay glass-rim absolute bottom-0 left-0 overflow-hidden shadow-popover",
                open ? "w-[min(30rem,calc(100vw-1rem))] shadow-dialog" : "h-9 w-full touch:h-11",
              )}
            >
              <AnimatePresence mode="popLayout" initial={false}>
                {open ? (
                  <m.div
                    key="panel"
                    layout="position"
                    id={panelId}
                    role="region"
                    aria-label="Activity"
                    initial={{ opacity: 0 }}
                    // Starts as the pill's content leaves: no empty frame between them.
                    animate={{ opacity: 1, transition: { delay: 0.04, duration: 0.18 } }}
                    exit={{ opacity: 0, transition: { duration: 0.08 } }}
                    className="flex w-[min(30rem,calc(100vw-1rem))] flex-col"
                  >
                    <div className="flex h-10 shrink-0 items-center justify-between border-b border-border pr-1.5 pl-3">
                      <span className="text-sm font-medium text-foreground">
                        Activity <span className="font-mono text-xs text-muted-foreground tabular-nums">{items.length}</span>
                      </span>
                      <Button ref={closeRef} variant="ghost" size="icon-sm" aria-label="Close activity" onClick={() => setOpen(false)}>
                        <XIcon />
                      </Button>
                    </div>
                    <ul className="max-h-50 overflow-y-auto">
                      {items.map((a) => (
                        <li key={a.key} className="flex h-10 items-center touch:h-11 gap-2 border-b border-row-divider pr-1.5 pl-3 last:border-b-0">
                          <Glyph state={a.state} />
                          <Link
                            href={a.href}
                            onClick={() => setOpen(false)}
                            className="min-w-0 flex-1 truncate rounded-sm text-xs underline-offset-4 outline-none hover:underline hover:decoration-primary focus-visible:ring-2 focus-visible:ring-ring/50"
                          >
                            <Phrase a={a} />
                            {a.bulk && a.state === "running" && <span className="text-muted-foreground tabular-nums"> · {a.bulk.progress}</span>}
                            {a.detail && <span className="text-muted-foreground"> · {a.detail}</span>}
                          </Link>
                          {a.bulk && (
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Show each result: ${phraseText(a)}`}
                              title="Results"
                              onClick={() => {
                                setOpen(false);
                                if (a.bulk) bulk.show(a.bulk.envId, a.bulk.jobId);
                              }}
                            >
                              <ListChecksIcon />
                            </Button>
                          )}
                          {a.output && (
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Show output: ${phraseText(a)}`}
                              aria-pressed={shown?.key === a.key}
                              className={cn(shown?.key === a.key && "bg-muted text-foreground")}
                              onClick={() => setSelected(a.key)}
                            >
                              <SquareTerminalIcon />
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                    {shown?.output && (
                      <JobOutput
                        key={shown.output.path}
                        path={shown.output.path}
                        label={shown.output.label}
                        status={(job) => <span className="text-foreground">{JOB_STATE_LABEL[job.status] ?? job.status}</span>}
                        className="h-56 border-t border-border bg-panel"
                      />
                    )}
                  </m.div>
                ) : (
                  lead && (
                    <m.button
                      key="pill"
                      ref={pillRef}
                      layout="position"
                      type="button"
                      aria-expanded={false}
                      aria-label={`Activity: ${phraseText(lead)}${items.length > 1 ? `, and ${items.length - 1} more` : ""}. Show details`}
                      onClick={() => setOpen(true)}
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1, transition: { delay: 0.06, duration: 0.18 } }}
                      exit={{ opacity: 0, transition: { duration: 0.08 } }}
                      className="flex h-9 w-full items-center gap-2 rounded-[inherit] px-3 touch:h-11 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                    >
                      <Glyph state={lead.state} />
                      {/* The phrase rolls up when the lead changes (a new job, or one finishing). */}
                      <span className="relative min-w-0 flex-1 overflow-hidden">
                        <AnimatePresence mode="popLayout" initial={false}>
                          <m.span
                            key={`${lead.key}:${lead.state}`}
                            initial={{ opacity: 0, ...move("translateY(10px)") }}
                            animate={{ opacity: 1, ...move("translateY(0px)") }}
                            exit={{ opacity: 0, ...move("translateY(-10px)") }}
                            transition={springIsland}
                            className="block truncate"
                          >
                            <Phrase a={lead} pill />
                          </m.span>
                        </AnimatePresence>
                      </span>
                      {items.length > 1 && <span className="shrink-0 font-mono text-muted-foreground tabular-nums">+{items.length - 1}</span>}
                    </m.button>
                  )
                )}
              </AnimatePresence>
            </m.div>
          </m.div>
        )}
      </AnimatePresence>
    </MotionLayoutProvider>
  );
}
