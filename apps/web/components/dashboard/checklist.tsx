"use client";

import type { UserNotice } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { toast } from "@rampart/ui/components/toast";
import { cn } from "@rampart/ui/lib/utils";
import { FOCUS_ROW } from "@rampart/ui/lib/focus";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, ChevronRightIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  dashboardKeys,
  ONBOARDING_LABEL,
  onboardingApi,
  onboardingQuery,
} from "@/lib/dashboard";
import { useCan, useMe } from "@/lib/permissions";
import { queuedNow } from "@/lib/scan-activity";
import { accountApi } from "@/lib/users";
import { scannerStatusQuery, vulnerabilitiesQuery } from "@/lib/vulnerabilities";
import { reportError } from "@/lib/report-error";

/**
 * The "first image scan" step, live: it can't finish on its own on an empty
 * host, and the first scan waits on a database download that takes minutes.
 * Say which, roughly how long, and point at what moves it forward.
 */
function useScanStep(envId: string | null, active: boolean): { hint: string; href: string | null } | null {
  const me = useMe();
  const canScans = me.permissions.includes("scans:read");
  const canCreateStack = useCan("stacks:manage", envId);
  const scanner = useQuery({ ...scannerStatusQuery(), enabled: active && canScans });
  const vulns = useQuery({ ...vulnerabilitiesQuery(envId ?? ""), enabled: active && canScans && envId !== null });
  if (!active || !envId) return null;
  const db = scanner.data?.db;
  if (db?.state === "updating" && !db.downloadedAt) {
    return { hint: "Downloading the vulnerability database (about 70 MB, 1 to 5 min); scans follow on their own.", href: `/env/${envId}/vulnerabilities` };
  }
  const queue = scanner.data?.queue;
  const first = queue?.running[0];
  if (first) {
    const more = queue ? queue.running.length - 1 + queuedNow(queue).length : 0;
    return { hint: `Scanning ${first.imageRef ?? "an image"}, usually under a minute${more > 0 ? `; ${more} more queued` : ""}.`, href: `/env/${envId}/vulnerabilities` };
  }
  if (vulns.data && vulns.data.images.length === 0) {
    return canCreateStack
      ? { hint: "This host has no images yet: deploy a first stack to have something to scan.", href: `/env/${envId}/stacks/new` }
      : { hint: "This host has no images to scan yet.", href: null };
  }
  return null;
}

/** First-run checklist: shown until every step is done or the user dismisses it. */
export function OnboardingChecklist() {
  const queryClient = useQueryClient();
  const { data } = useQuery(onboardingQuery());
  const params = useParams<{ envId?: string }>();
  const scanStep = useScanStep(params.envId ?? null, Boolean(data?.visible && data.steps.some((s) => s.id === "scan" && !s.done)));
  const dismiss = useMutation({
    mutationFn: onboardingApi.dismiss,
    onSuccess: (o) => queryClient.setQueryData(dashboardKeys.onboarding, o),
  });
  // A recommended step, dismissed on its own: it never comes back.
  const skip = useMutation({
    mutationFn: (notice: UserNotice) => accountApi.dismissNotice(notice),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: dashboardKeys.onboarding }),
    onError: (e) => reportError("Couldn't skip the step", e),
  });
  // Steps seen undone while this page is open: when one of them turns done,
  // its check pops in (motion.css, `.check-in`). Done on arrival: just shown.
  const [seenUndone, setSeenUndone] = useState<ReadonlySet<string>>(() => new Set());
  const undone = data?.steps.filter((s) => !s.done).map((s) => s.id) ?? [];
  if (undone.some((id) => !seenUndone.has(id))) setSeenUndone(new Set([...seenUndone, ...undone]));
  const [unfolded, setUnfolded] = useState(false);
  if (!data?.visible) return null;
  const done = data.steps.filter((s) => s.done).length;
  // What was done before this visit takes one line; a step finished just now stays to show its check.
  const past = data.steps.filter((s) => s.done && !seenUndone.has(s.id));
  const steps = [...data.steps.filter((s) => !past.includes(s)), ...(unfolded ? past : [])];
  return (
    <section
      aria-labelledby="checklist-heading"
      className="border-b border-border"
    >
      <h2
        id="checklist-heading"
        className="flex h-8 items-center justify-between bg-group-header px-4 text-xs font-medium text-muted-foreground"
      >
        <span>
          Getting started{" "}
          <span className="font-normal tabular-nums">
            · {done} of {data.steps.length}
          </span>
        </span>
        <Button
          variant="ghost"
          size="xs"
          onClick={() => dismiss.mutate()}
          disabled={dismiss.isPending}
          aria-label="Dismiss the getting started checklist"
        >
          <XIcon data-icon="inline-start" />
          Dismiss
        </Button>
      </h2>
      <ol>
        {steps.map((step) => {
          const live = step.id === "scan" && !step.done ? scanStep : null;
          const label = live ? { ...ONBOARDING_LABEL[step.id], hint: live.hint } : ONBOARDING_LABEL[step.id];
          const href = live ? live.href : step.href;
          const body = (
            <>
              <span
                aria-hidden="true"
                className={cn(
                  "flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors duration-(--duration-base) ease-out",
                  step.done
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border-strong",
                )}
              >
                {step.done && <CheckIcon className={cn("size-3", seenUndone.has(step.id) && "check-in")} />}
              </span>
              <span
                className={cn(
                  "shrink-0",
                  step.done
                    ? "text-muted-foreground line-through decoration-border-strong"
                    : "text-foreground",
                )}
              >
                {label.title}
              </span>
              <span className="truncate text-xs text-muted-foreground" title={label.hint}>
                {label.hint}
              </span>
              <span className="sr-only">
                {step.done ? "(done)" : "(to do)"}
              </span>
            </>
          );
          return (
            <li
              key={step.id}
              className="flex items-center border-b border-border last:border-b-0"
            >
              {href && !step.done ? (
                <Link
                  href={href}
                  className={cn("flex h-10 touch:h-11 min-w-0 flex-1 items-center gap-3 px-4 text-sm hover:bg-group-header/60", FOCUS_ROW)}
                >
                  {body}
                </Link>
              ) : (
                <div className="flex h-10 touch:h-11 min-w-0 flex-1 items-center gap-3 px-4 text-sm">
                  {body}
                </div>
              )}
              {step.notice && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="mr-4 text-muted-foreground"
                  aria-label={`Skip: ${label.title}`}
                  disabled={skip.isPending}
                  onClick={() => step.notice && skip.mutate(step.notice)}
                >
                  Skip
                </Button>
              )}
            </li>
          );
        })}
      </ol>
      {past.length > 0 && (
        <button
          type="button"
          aria-expanded={unfolded}
          onClick={() => setUnfolded(!unfolded)}
          className={cn("flex h-8 touch:h-11 w-full items-center gap-3 border-t border-border px-4 text-left text-xs text-muted-foreground hover:bg-group-header/60 hover:text-foreground", FOCUS_ROW)}
        >
          <ChevronRightIcon aria-hidden="true" className={cn("size-4 shrink-0 transition-transform duration-(--duration-fast) ease-out", unfolded && "rotate-90")} />
          {past.length} {past.length === 1 ? "step" : "steps"} done
        </button>
      )}
    </section>
  );
}

/** On the Posture page: record the visit once (the "Review the posture" step). */
export function useRecordPostureVisit() {
  const queryClient = useQueryClient();
  const { data } = useQuery(onboardingQuery());
  const sent = useRef(false);
  const viewed = data?.steps.find((s) => s.id === "posture")?.done;
  useEffect(() => {
    if (!data || viewed || sent.current) return;
    sent.current = true;
    onboardingApi
      .postureViewed()
      .then((o) => queryClient.setQueryData(dashboardKeys.onboarding, o))
      .catch(() => {
        sent.current = false;
      });
  }, [data, viewed, queryClient]);
}
