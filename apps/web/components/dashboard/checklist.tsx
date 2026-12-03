"use client";

import { Button } from "@bulkhead/ui/components/button";
import { cn } from "@bulkhead/ui/lib/utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef } from "react";
import {
  dashboardKeys,
  ONBOARDING_LABEL,
  onboardingApi,
  onboardingQuery,
} from "@/lib/dashboard";

/** First-run checklist: shown until every step is done or the user dismisses it. */
export function OnboardingChecklist() {
  const queryClient = useQueryClient();
  const { data } = useQuery(onboardingQuery());
  const dismiss = useMutation({
    mutationFn: onboardingApi.dismiss,
    onSuccess: (o) => queryClient.setQueryData(dashboardKeys.onboarding, o),
  });
  if (!data?.visible) return null;
  const done = data.steps.filter((s) => s.done).length;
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
        {data.steps.map((step) => {
          const label = ONBOARDING_LABEL[step.id];
          const body = (
            <>
              <span
                aria-hidden="true"
                className={cn(
                  "flex size-4 shrink-0 items-center justify-center rounded-full border",
                  step.done
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border-strong",
                )}
              >
                {step.done && <CheckIcon className="size-3" />}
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
              <span className="truncate text-xs text-muted-foreground">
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
              className="border-b border-border last:border-b-0"
            >
              {step.href && !step.done ? (
                <Link
                  href={step.href}
                  className="flex h-10 items-center gap-3 px-4 text-sm hover:bg-group-header/60 focus-visible:bg-group-header focus-visible:outline-none"
                >
                  {body}
                </Link>
              ) : (
                <div className="flex h-10 items-center gap-3 px-4 text-sm">
                  {body}
                </div>
              )}
            </li>
          );
        })}
      </ol>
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
