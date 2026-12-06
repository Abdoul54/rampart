"use client";

import {
  addDays,
  FINDING_SEVERITIES,
  type PostureSnapshot,
} from "@rampart/shared";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@rampart/ui/components/toggle-group";
import { cn } from "@rampart/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, type MouseEvent, useMemo, useState } from "react";
import { formatDay, trendQuery } from "@/lib/dashboard";
import { SEVERITY_LABEL } from "@/lib/posture";
import { SkeletonRows } from "@rampart/ui/components/skeleton";

const FILL: Record<(typeof FINDING_SEVERITIES)[number], string> = {
  critical: "fill-severity-critical",
  high: "fill-severity-high",
  medium: "fill-severity-medium",
  low: "fill-severity-low",
};
const SWATCH: Record<(typeof FINDING_SEVERITIES)[number], string> = {
  critical: "bg-severity-critical",
  high: "bg-severity-high",
  medium: "bg-severity-medium",
  low: "bg-severity-low",
};
/** Bottom-up stacking: critical on top, where the eye lands. */
const STACK = [...FINDING_SEVERITIES].reverse();

const total = (p: PostureSnapshot) =>
  p.findings.critical + p.findings.high + p.findings.medium + p.findings.low;

/** Every day of the range, with its snapshot or a gap. */
function daysOf(from: string, to: string, points: PostureSnapshot[]) {
  const byDay = new Map(points.map((p) => [p.day, p]));
  const out: { day: string; point: PostureSnapshot | null }[] = [];
  for (let day = from; day <= to; day = addDays(day, 1))
    out.push({ day, point: byDay.get(day) ?? null });
  return out;
}

/** The score line, broken at gaps. A day alone between gaps has no line: it is drawn as a dot (`loneDays`). */
function scorePath(days: { point: PostureSnapshot | null }[]): string {
  let d = "";
  let inRun = false;
  days.forEach(({ point }, i) => {
    if (!point) {
      inRun = false;
      return;
    }
    d += `${inRun ? " L" : " M"} ${i + 0.5} ${100 - point.score}`;
    inRun = true;
  });
  return d.trim();
}

/**
 * Days with a snapshot but none the day before or after. The SVG is stretched
 * to the width (preserveAspectRatio="none"), so a dot drawn in it would be a
 * sliver: these are drawn in HTML instead, as real dots.
 */
function loneDays(days: { point: PostureSnapshot | null }[]) {
  return days.flatMap(({ point }, i) =>
    point && !days[i - 1]?.point && !days[i + 1]?.point ? [{ i, score: point.score }] : [],
  );
}

function Tooltip({
  day,
  point,
  left,
}: {
  day: string;
  point: PostureSnapshot | null;
  left: number;
}) {
  return (
    <div
      role="status"
      className="pointer-events-none absolute top-0 z-10 w-48 -translate-x-1/2 rounded-md border border-border-strong bg-background px-2.5 py-2 text-xs shadow-none"
      style={{ left: `clamp(6rem, ${left}%, calc(100% - 6rem))` }}
    >
      <div className="mb-1 text-muted-foreground">
        {formatDay(day, { weekday: "short", month: "short", day: "numeric" })}
      </div>
      {point ? (
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5">
          <dt className="text-muted-foreground">Score</dt>
          <dd className="font-mono tabular-nums text-foreground">
            {point.score} · {point.grade}
          </dd>
          {FINDING_SEVERITIES.map((s) => (
            <div key={s} className="contents">
              <dt className="flex items-center gap-1.5 text-muted-foreground">
                <span
                  aria-hidden="true"
                  className={cn("size-1.5 rounded-full", SWATCH[s])}
                />
                {SEVERITY_LABEL[s]}
              </dt>
              <dd className="font-mono tabular-nums text-foreground">
                {point.findings[s]}
              </dd>
            </div>
          ))}
          {point.criticalCves !== null && (
            <>
              <dt className="text-muted-foreground">Critical CVEs</dt>
              <dd className="font-mono tabular-nums text-foreground">
                {point.criticalCves}
              </dd>
            </>
          )}
          <dt className="text-muted-foreground">Containers</dt>
          <dd className="font-mono tabular-nums text-foreground">
            {point.containers.running}/{point.containers.total}
          </dd>
        </dl>
      ) : (
        <div className="text-muted-foreground">
          No snapshot (offline or not evaluated)
        </div>
      )}
    </div>
  );
}

function Charts({
  from,
  to,
  points,
}: {
  from: string;
  to: string;
  points: PostureSnapshot[];
}) {
  const days = useMemo(() => daysOf(from, to, points), [from, to, points]);
  const dots = useMemo(() => loneDays(days), [days]);
  const [active, setActive] = useState<number | null>(null);
  const n = days.length;
  const maxFindings = Math.max(1, ...points.map(total));
  const withData = days.flatMap((d, i) => (d.point ? [i] : []));

  const pick = (e: MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const i = Math.floor(((e.clientX - rect.left) / rect.width) * n);
    setActive(Math.max(0, Math.min(n - 1, i)));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!withData.length) return;
    // Arrows step between days that have a snapshot.
    const pos = active === null ? -1 : withData.indexOf(active);
    if (e.key === "ArrowRight")
      setActive(
        withData[pos < 0 ? 0 : Math.min(withData.length - 1, pos + 1)] ?? null,
      );
    else if (e.key === "ArrowLeft")
      setActive(
        withData[pos < 0 ? withData.length - 1 : Math.max(0, pos - 1)] ?? null,
      );
    else if (e.key === "Home") setActive(withData[0] ?? null);
    else if (e.key === "End") setActive(withData.at(-1) ?? null);
    else if (e.key === "Escape") setActive(null);
    else return;
    e.preventDefault();
  };
  const left = active === null ? 0 : ((active + 0.5) / n) * 100;
  const last = points.at(-1);
  const summary = last
    ? `Posture over ${n} days: ${points.length} daily snapshots. Latest ${formatDay(last.day)}: score ${last.score}, grade ${last.grade}, ${total(last)} open findings.`
    : "No snapshots in this range.";

  return (
    <div className="px-4 py-3">
      <div className="flex">
        {/* Y axis labels (HTML, so the text never stretches with the SVG). */}
        <div
          aria-hidden="true"
          className="relative mr-2 w-6 shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums"
        >
          <span className="absolute top-0 right-0 -translate-y-1/2">100</span>
          <span className="absolute top-[60px] right-0 -translate-y-1/2">
            50
          </span>
          <span className="absolute top-[120px] right-0 -translate-y-1/2">
            0
          </span>
          <span className="absolute top-[144px] right-0">{maxFindings}</span>
          <span className="absolute top-[204px] right-0 -translate-y-full">
            0
          </span>
        </div>
        <div
          role="img"
          aria-label={summary}
          tabIndex={0}
          onMouseMove={pick}
          onMouseLeave={() => setActive(null)}
          onKeyDown={onKey}
          onBlur={() => setActive(null)}
          className="relative min-w-0 flex-1 cursor-crosshair rounded-sm focus-visible:outline-1 focus-visible:outline-offset-4 focus-visible:outline-primary"
        >
          {/* Score, 0–100. */}
          <svg
            viewBox={`0 0 ${n} 100`}
            preserveAspectRatio="none"
            className="block h-[120px] w-full overflow-visible"
            aria-hidden="true"
          >
            {[0, 50, 100].map((y) => (
              <line
                key={y}
                x1={0}
                x2={n}
                y1={y}
                y2={y}
                className="stroke-border"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
            ))}
            <path
              d={scorePath(days)}
              fill="none"
              className="stroke-primary"
              strokeWidth={1.75}
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          {dots.map(({ i, score }) => (
            <span
              key={i}
              aria-hidden="true"
              className="pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary"
              style={{ left: `${((i + 0.5) / n) * 100}%`, top: `${((100 - score) / 100) * 120}px` }}
            />
          ))}
          {/* Open findings by severity, stacked. */}
          <svg
            viewBox={`0 0 ${n} 60`}
            preserveAspectRatio="none"
            className="mt-6 block h-[60px] w-full"
            aria-hidden="true"
          >
            <line
              x1={0}
              x2={n}
              y1={60}
              y2={60}
              className="stroke-border"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
            {days.map(({ point }, i) => {
              if (!point) return null;
              let y = 60;
              return STACK.map((s) => {
                const h = (point.findings[s] / maxFindings) * 60;
                if (h <= 0) return null;
                y -= h;
                return (
                  <rect
                    key={`${i}-${s}`}
                    x={i + 0.15}
                    width={0.7}
                    y={y}
                    height={h}
                    className={FILL[s]}
                  />
                );
              });
            })}
          </svg>
          {/* Draws in once, left to right (motion.css, `.chart-reveal`). */}
          <span aria-hidden="true" className="chart-reveal absolute -inset-x-1 -inset-y-1" />
          {active !== null && (
            <>
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 w-px bg-border-strong"
                style={{ left: `${left}%` }}
              />
              <div className="absolute inset-x-0 -top-2">
                <Tooltip
                  day={days[active]?.day ?? from}
                  point={days[active]?.point ?? null}
                  left={left}
                />
              </div>
            </>
          )}
        </div>
      </div>
      <div
        className="mt-1.5 ml-8 flex justify-between font-mono text-[10px] text-muted-foreground"
        aria-hidden="true"
      >
        <span>{formatDay(from)}</span>
        <span>{formatDay(days[Math.floor(n / 2)]?.day ?? from)}</span>
        <span>{formatDay(to)}</span>
      </div>
      <div className="mt-2 ml-8 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden="true"
            className="h-0.5 w-3 rounded-full bg-primary"
          />
          Score
        </span>
        {FINDING_SEVERITIES.map((s) => (
          <span key={s} className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={cn("size-2 rounded-[2px]", SWATCH[s])}
            />
            {SEVERITY_LABEL[s]} findings
          </span>
        ))}
        <span className="ml-auto">One snapshot per UTC day</span>
      </div>
      {/* The numbers, for screen readers. */}
      <table className="sr-only">
        <caption>Daily posture snapshots</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col">Score</th>
            <th scope="col">Grade</th>
            {FINDING_SEVERITIES.map((s) => (
              <th key={s} scope="col">
                {SEVERITY_LABEL[s]} findings
              </th>
            ))}
            <th scope="col">Critical CVEs</th>
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.day}>
              <th scope="row">{formatDay(p.day, { dateStyle: "medium" })}</th>
              <td>{p.score}</td>
              <td>{p.grade}</td>
              {FINDING_SEVERITIES.map((s) => (
                <td key={s}>{p.findings[s]}</td>
              ))}
              <td>{p.criticalCves ?? "unknown"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * One snapshot so far (the first day): a 30-day chart would be one dot in a
 * corner, so say when the trend starts instead. The snapshot's own numbers
 * aren't repeated: it is the day's first evaluation, and the live score above
 * may already differ.
 */
function FirstSnapshot({ point }: { point: PostureSnapshot }) {
  return (
    <p className="flex min-h-11 items-center px-4 py-2 text-xs text-muted-foreground">
      The trend starts tomorrow. Rampart keeps one snapshot per UTC day, taken
      at the day&apos;s first evaluation; the first one is from{" "}
      {formatDay(point.day)}.
    </p>
  );
}

/** Overview: score trend and open findings by severity, from the daily snapshots. */
export function PostureTrendPanel({ envId }: { envId: string }) {
  const [days, setDays] = useState<30 | 90>(30);
  const { data, isPending, error } = useQuery(trendQuery(envId, days));
  return (
    <section aria-labelledby="trend-heading" className="border-b border-border">
      <h2
        id="trend-heading"
        className="flex h-8 items-center justify-between bg-group-header px-4 text-xs font-medium text-muted-foreground"
      >
        Posture trend
        <ToggleGroup
          value={[String(days)]}
          onValueChange={(v: string[]) =>
            v[0] && setDays(v[0] === "90" ? 90 : 30)
          }
          variant="outline"
          size="sm"
          aria-label="Range"
          className="h-6"
        >
          <ToggleGroupItem value="30" className="h-6 px-2 text-xs">
            30 days
          </ToggleGroupItem>
          <ToggleGroupItem value="90" className="h-6 px-2 text-xs">
            90 days
          </ToggleGroupItem>
        </ToggleGroup>
      </h2>
      {isPending ? (
        <SkeletonRows label="Loading the trend" rows={3} columns={1} />
      ) : error || !data ? (
        <p className="flex h-11 items-center px-4 text-xs text-muted-foreground">
          Couldn&apos;t load the trend.
        </p>
      ) : data.points.length === 0 ? (
        <p className="flex h-11 items-center px-4 text-xs text-muted-foreground">
          No history yet: a snapshot is taken once a day, after the first
          evaluation.
        </p>
      ) : data.points.length === 1 && data.points[0] ? (
        <FirstSnapshot point={data.points[0]} />
      ) : (
        <Charts from={data.from} to={data.to} points={data.points} />
      )}
    </section>
  );
}
