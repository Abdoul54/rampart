"use client";

import { PENALTIES } from "@rampart/policy";
import { FINDING_SEVERITIES, type FindingSeverity, type SeverityCounts } from "@rampart/shared";
import { RollingNumber } from "@rampart/ui/components/rolling-number";
import { spring } from "@rampart/ui/lib/motion";
import { cn } from "@rampart/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { m } from "motion/react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { fleetQuery } from "@/lib/dashboard";
import { useCan } from "@/lib/permissions";
import { postureQuery, SEVERITY_BG, SEVERITY_LABEL, SEVERITY_TEXT } from "@/lib/posture";
import { environmentsQuery } from "@/lib/environments";

interface LineData {
  /** The counts shown: this environment's, or summed over every readable one. */
  counts: SeverityCounts;
  /** What the line's length and split come from: this environment, or the worst one. Counted per service, like the score. */
  line: { counts: SeverityCounts; score: number };
  /** Said to screen readers: "in this environment", "in 3 environments". */
  scope: string;
  /** The environment it covers, by name. */
  env: string | null;
  /** Outside an environment, with two or more: the one with the lowest score. */
  worst: string | null;
  href: string;
}

/** A segment this narrow still shows (a fraction of the header's width). */
const MIN_SEGMENT = 0.006;

/**
 * What The Line shows: the current environment's open findings, or on pages
 * outside an environment (audit, settings) the counts summed over every
 * environment the user can read, with the line and score of the worst one
 * (lowest score; most criticals on a tie), named. A mean would hide the one
 * that needs attention. Nothing until there is a score to show.
 */
function useLineData(): LineData | null {
  const params = useParams<{ envId?: string }>();
  const { data: environments } = useQuery(environmentsQuery());
  const current = environments?.find((e) => e.id === params.envId);
  // An address with an environment that isn't there (the not-found page) is outside them all.
  const envId = environments && !current ? undefined : params.envId;
  const canPosture = useCan("posture:read", envId ?? null);
  const posture = useQuery({ ...postureQuery(envId ?? ""), enabled: Boolean(envId) && canPosture });
  const fleet = useQuery({ ...fleetQuery(), enabled: !envId });

  if (envId) {
    const d = canPosture ? posture.data : undefined;
    if (!d?.evaluatedAt) return null;
    return { counts: d.counts, line: { counts: d.scoreCounts, score: d.score }, scope: current ? `in the environment ${current.name}` : "in this environment", env: current?.name ?? null, worst: null, href: `/env/${envId}/posture` };
  }
  const rows = (fleet.data ?? []).flatMap((r) => (r.openFindings && r.score !== null ? [{ ...r, openFindings: r.openFindings, score: r.score }] : []));
  const worst = [...rows].sort((a, b) => a.score - b.score || b.openFindings.critical - a.openFindings.critical)[0];
  if (!worst) return null;
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const r of rows) for (const s of FINDING_SEVERITIES) counts[s] += r.openFindings[s];
  return {
    counts,
    line: { counts: worst.scoreCounts ?? worst.openFindings, score: worst.score },
    scope: rows.length === 1 ? "in this environment" : `in ${rows.length} environments`,
    env: null,
    worst: rows.length >= 2 ? worst.name : null,
    href: "/",
  };
}

/**
 * Where each segment ends, as a fraction of the width, left to right from
 * critical to low. The whole line is the distance to a perfect score
 * (100 − score), shared out by what each severity costs (its penalty times
 * its count): fixing a finding shortens its own segment and the line.
 */
export function lineStops(counts: SeverityCounts, score: number): Record<FindingSeverity, number> {
  const weights = FINDING_SEVERITIES.map((s) => counts[s] * PENALTIES[s]);
  const total = weights.reduce((a, b) => a + b, 0);
  const length = total === 0 ? 0 : Math.max(0, Math.min(100, 100 - score)) / 100;
  let end = 0;
  const stops = { critical: 0, high: 0, medium: 0, low: 0 };
  FINDING_SEVERITIES.forEach((s, i) => {
    if (counts[s] > 0) end += Math.max(MIN_SEGMENT, (length * (weights[i] ?? 0)) / total);
    stops[s] = Math.min(1, end);
  });
  return stops;
}

/**
 * The Line ("Hold the line"): a 2px strip along the bottom edge of the page
 * header, the open findings by severity, with their counts next to the title
 * so the colour never stands alone. Below `md` both are hidden and a labelled
 * chip shows the criticals, when there are any. When a finding is fixed its segment
 * shrinks with a spring; appearing with the page, it is simply there (it is
 * on every page, so it never animates in).
 */
export function TheLine({ detail = false }: { /** On one container's or stack's page, the counts say whose they are: the environment's, not its. */ detail?: boolean }) {
  const data = useLineData();
  if (!data) return null;
  const { counts, line, scope, env, worst, href } = data;
  const present = FINDING_SEVERITIES.filter((s) => counts[s] > 0);
  const stops = lineStops(line.counts, line.score);
  const spoken =
    (present.length
      ? `Open findings ${scope}: ${present.map((s) => `${counts[s]} ${s}`).join(", ")}.`
      : `No open findings ${scope}.`) + (worst ? ` Worst: ${worst}, score ${line.score}.` : ` Score ${line.score}.`);

  return (
    <>
      <Link
        href={href}
        aria-label={`${spoken} Open the findings.`}
        className="ml-2 hidden shrink-0 items-center gap-3 rounded-sm text-xs text-muted-foreground transition-colors duration-(--duration-base) ease-out hover:text-foreground focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-primary md:flex"
      >
        {present.length === 0 ? (
          <span>No open findings</span>
        ) : (
          present.map((s) => (
            <span key={s} className="inline-flex items-center gap-1.5">
              <RollingNumber value={counts[s]} className="font-medium text-foreground" />
              <span aria-hidden="true" className={cn("size-1.5 rounded-full", SEVERITY_BG[s])} />
              <span className={SEVERITY_TEXT[s]}>{SEVERITY_LABEL[s]}</span>
            </span>
          ))
        )}
        {detail && env && (
          <span className="max-lg:hidden">
            in <span className="font-mono text-foreground">{env}</span>
          </span>
        )}
        {worst && (
          <span>
            · worst: <span className="font-mono text-foreground">{worst}</span>
          </span>
        )}
      </Link>
      {/* Narrow screens: no line and no counts, but criticals still show, labelled. */}
      {counts.critical > 0 && (
        // The link is a 44px touch target; the chip is drawn inside it.
        <Link
          href={href}
          aria-label={`${spoken} Open the findings.`}
          className="group/chip ml-auto flex h-11 shrink-0 items-center rounded-sm pl-1 outline-none md:hidden"
        >
          <span className="inline-flex h-6 items-center gap-1.5 rounded-sm border border-border-strong px-1.5 text-xs whitespace-nowrap group-focus-visible/chip:outline-1 group-focus-visible/chip:outline-offset-2 group-focus-visible/chip:outline-primary">
            <RollingNumber value={counts.critical} className="font-medium text-foreground" />
            <span aria-hidden="true" className="size-1.5 rounded-full bg-severity-critical" />
            <span className="text-severity-critical">critical</span>
          </span>
        </Link>
      )}
      <span aria-hidden="true" data-testid="the-line" className="pointer-events-none absolute inset-x-0 -bottom-px hidden h-0.5 overflow-hidden md:block">
        {/* Widest first: each severity covers the one after it up to its own stop. */}
        {[...FINDING_SEVERITIES].reverse().map((s) => (
          <m.span
            key={s}
            className={cn("absolute inset-0 origin-left", SEVERITY_BG[s])}
            initial={false}
            animate={{ transform: `scaleX(${stops[s]})` }}
            transition={spring}
          />
        ))}
      </span>
    </>
  );
}
