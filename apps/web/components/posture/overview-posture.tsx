"use client";

import { Spinner } from "@rampart/ui/components/spinner";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { findingHref, postureQuery } from "@/lib/posture";
import { CountsText, FindingRows, GradeBadge, HowCalculated, ScoreBar } from "./parts";

/** Overview: the environment's score and its four worst open findings. */
export function OverviewPosture({ envId }: { envId: string }) {
  const router = useRouter();
  const { data } = useQuery(postureQuery(envId));
  const href = `/env/${envId}/posture`;
  return (
    <section aria-labelledby="posture-heading">
      <h2 id="posture-heading" className="flex h-8 items-center justify-between bg-group-header px-4 text-xs font-medium text-muted-foreground">
        <Link href={href} className="hover:text-foreground">
          Posture
        </Link>
        <Link href={href} className="font-normal hover:text-foreground">
          All findings
        </Link>
      </h2>
      {!data ? (
        <div className="flex h-11 items-center gap-2 px-4 text-xs text-muted-foreground">
          <Spinner /> Loading…
        </div>
      ) : !data.evaluatedAt ? (
        <p className="flex h-11 items-center px-4 text-xs text-muted-foreground">
          {data.error ? `Not evaluated: ${data.error}` : "Not evaluated yet: the first run starts a few seconds after the API."}
        </p>
      ) : (
        <>
          <div className="flex min-h-11 flex-wrap items-center gap-x-5 gap-y-1 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
            <span className="flex items-center gap-2">
              <span>Score</span>
              <span className="font-mono text-sm font-medium text-foreground tabular-nums">{data.score}</span>
              <GradeBadge grade={data.grade} />
              <ScoreBar score={data.score} className="w-28" />
            </span>
            <CountsText counts={data.counts} />
            <span>
              policy <span className="font-mono text-foreground">{data.policy.name}</span>
              {(data.policy.mode === "block" || data.policyViolations > 0) && (
                <>
                  {" "}
                  · <span className="font-medium text-foreground tabular-nums">{data.policyViolations}</span> violating, flagged only
                </>
              )}
            </span>
            {data.statusCounts.accepted > 0 && (
              <span>
                <span className="font-medium text-foreground tabular-nums">{data.statusCounts.accepted}</span> accepted
              </span>
            )}
            <span className="ml-auto">
              <HowCalculated summary={data} />
            </span>
          </div>
          <FindingRows findings={data.top.slice(0, 4)} onOpen={(f) => router.push(findingHref(envId, f.id))} empty="No open findings." />
        </>
      )}
    </section>
  );
}
