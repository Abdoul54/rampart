"use client";

import { FINDING_SEVERITIES, type FleetRow, type SeverityCounts } from "@rampart/shared";
import { RollingNumber } from "@rampart/ui/components/rolling-number";
import { Skeleton } from "@rampart/ui/components/skeleton";
import { cn } from "@rampart/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useMemo } from "react";
import { EnvironmentStatusLabel } from "@/components/environments/status";
import { GradeBadge } from "@/components/posture/parts";
import { RelativeTime } from "@/components/relative-time";
import {
  type NarrowColumns,
  ResourceTable,
  resourceColumns,
} from "@/components/resources/resource-table";
import { ResourcesUnavailable } from "@/components/resources/unavailable";
import { PageHeader } from "@/components/shell/page-header";
import { fleetQuery, formatDay } from "@/lib/dashboard";
import { OnboardingChecklist } from "./checklist";
import { TrendArrow } from "./trend-arrow";
import { EmptyState } from "@/components/empty-state";
import { SkeletonRows } from "@rampart/ui/components/skeleton";
import { ServerIcon } from "lucide-react";
import { useCan } from "@/lib/permissions";
import { SEVERITY_BG } from "@/lib/posture";
import { lineStops } from "@/components/shell/the-line";

const UNREACHABLE = "Unreachable";
const AT_RISK = "At risk";
const HEALTHY = "Healthy";
const NO_DATA = "Not evaluated";
const GROUPS = [UNREACHABLE, AT_RISK, HEALTHY, NO_DATA] as const;

/** Grouped by risk: unreachable first, then anything with criticals or a D/F grade. */
function groupOf(r: FleetRow): string {
  if (r.status !== "online") return UNREACHABLE;
  if (r.score === null && r.criticalCves === null) return NO_DATA;
  const critical =
    (r.openFindings?.critical ?? 0) > 0 ||
    (r.criticalCves ?? 0) > 0 ||
    r.grade === "D" ||
    r.grade === "F";
  return critical ? AT_RISK : HEALTHY;
}

const dash = <span className="text-xs text-muted-foreground">—</span>;

/**
 * The environment's Line, small and still (a table cell never animates): the
 * distance to a perfect score by severity. The counts next to it carry the
 * meaning; this only shows the shape.
 */
function MiniLine({ counts, score }: { counts: SeverityCounts; score: number }) {
  const stops = lineStops(counts, score);
  return (
    <span aria-hidden="true" className="relative block h-1 w-16 shrink-0 self-center overflow-hidden rounded-full bg-border-strong">
      {[...FINDING_SEVERITIES].reverse().map((s) => (
        <span key={s} className={cn("absolute inset-0 origin-left", SEVERITY_BG[s])} style={{ transform: `scaleX(${stops[s]})` }} />
      ))}
    </span>
  );
}
const col = resourceColumns<FleetRow>();
const columns = [
  col.accessor("name", {
    header: "Environment",
    sortFn: "alphanumeric",
    cell: (i) => (
      <span className="flex min-w-0 items-center gap-3">
        <span className="truncate font-mono text-xs text-foreground">
          {i.getValue()}
        </span>
        <EnvironmentStatusLabel
          status={i.row.original.status}
          className="shrink-0 text-xs"
        />
      </span>
    ),
  }),
  col.accessor((r) => r.score ?? -1, {
    id: "score",
    header: "Score",
    sortFn: "basic",
    cell: (i) => {
      const r = i.row.original;
      if (r.score === null || !r.grade) return dash;
      return (
        <span
          className="flex items-center gap-2"
          title={
            r.asOf
              ? `As of ${formatDay(r.asOf, { dateStyle: "medium" })} (last snapshot)`
              : undefined
          }
        >
          <span className="font-mono text-xs font-medium tabular-nums text-foreground">
            {r.score}
          </span>
          <GradeBadge grade={r.grade} className="size-5" />
          {r.asOf && (
            <span className="text-xs text-muted-foreground">
              as of {formatDay(r.asOf)}
            </span>
          )}
        </span>
      );
    },
  }),
  col.accessor((r) => r.trend?.delta ?? 0, {
    id: "trend",
    header: "7 days",
    sortFn: "basic",
    cell: (i) => <TrendArrow trend={i.row.original.trend} />,
  }),
  col.accessor((r) => r.criticalCves ?? -1, {
    id: "criticalCves",
    header: "Critical CVEs",
    sortFn: "basic",
    cell: (i) => {
      const v = i.row.original.criticalCves;
      if (v === null) return dash;
      return (
        <span
          className={`font-mono text-xs tabular-nums ${v > 0 ? "text-severity-critical" : "text-muted-foreground"}`}
        >
          {v}
        </span>
      );
    },
  }),
  col.accessor(
    (r) =>
      r.openFindings
        ? r.openFindings.critical * 1e6 +
          r.openFindings.high * 1e3 +
          r.openFindings.medium +
          r.openFindings.low
        : -1,
    {
      id: "findings",
      header: "Open findings",
      sortFn: "basic",
      cell: (i) => {
        const f = i.row.original.openFindings;
        if (!f) return dash;
        const total = f.critical + f.high + f.medium + f.low;
        return (
          <span
            className="flex items-baseline gap-2 text-xs tabular-nums"
            aria-label={`${total} open: ${f.critical} critical, ${f.high} high, ${f.medium} medium, ${f.low} low`}
          >
            {i.row.original.score !== null && <MiniLine counts={f} score={i.row.original.score} />}
            <span className="font-mono text-foreground">{total}</span>
            {f.critical > 0 && (
              <span className="text-severity-critical">
                {f.critical} critical
              </span>
            )}
            {f.critical === 0 && f.high > 0 && (
              <span className="text-severity-high">{f.high} high</span>
            )}
          </span>
        );
      },
    },
  ),
  col.accessor((r) => r.containers?.total ?? -1, {
    id: "containers",
    header: "Containers",
    sortFn: "basic",
    cell: (i) => {
      const c = i.row.original.containers;
      if (!c) return dash;
      return (
        <span
          className="font-mono text-xs tabular-nums text-foreground"
          aria-label={`${c.running} running of ${c.total}`}
        >
          {c.running}
          <span className="text-muted-foreground">/{c.total}</span>
        </span>
      );
    },
  }),
  col.accessor((r) => r.lastSeenAt ?? "", {
    id: "lastSeenAt",
    header: "Last seen",
    sortFn: "alphanumeric",
    cell: (i) => (
      <span className="text-xs text-muted-foreground">
        <RelativeTime iso={i.row.original.lastSeenAt} />
      </span>
    ),
  }),
];

const GRID = "grid-cols-[minmax(14rem,2fr)_9rem_4.5rem_6.5rem_11rem_6rem_7rem]";
/** Phone (below md): what tells rows apart; the detail has the rest. */
const NARROW: NarrowColumns = { keep: ["name", "score"], grid: "max-md:grid-cols-[minmax(0,1fr)_6rem]" };

/** Home with two or more environments: one row per environment, worst first. */
export function FleetView() {
  const router = useRouter();
  const { data, isPending, error } = useQuery(fleetQuery());
  const rows = useMemo(() => data ?? [], [data]);
  const canManageEnvs = useCan("environments:manage");
  const online = rows.filter((r) => r.status === "online").length;
  const criticalCves = rows.reduce((n, r) => n + (r.criticalCves ?? 0), 0);
  const atRisk = rows.filter((r) => groupOf(r) === AT_RISK).length;

  if (error) return <ResourcesUnavailable title="Fleet" what="environments" />;
  return (
    <>
      <PageHeader title="Fleet" />
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-5 gap-y-1 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
        {data ? (
          <>
            <span>
              <RollingNumber value={online} className="font-mono text-sm font-medium text-foreground" />{" "}
              of {rows.length} online
            </span>
            <span>
              <RollingNumber value={atRisk} className={`font-mono text-sm font-medium ${atRisk ? "text-severity-high" : "text-foreground"}`} />{" "}
              at risk
            </span>
            <span>
              Critical CVEs{" "}
              <RollingNumber value={criticalCves} className={`font-mono text-sm font-medium ${criticalCves ? "text-severity-critical" : "text-foreground"}`} />
              <span className="sr-only"> (summed per environment)</span>
            </span>
          </>
        ) : (
          <span role="status" className="flex items-center gap-5">
            <span className="sr-only">Loading the fleet summary</span>
            <Skeleton className="w-20" />
            <Skeleton className="w-16" />
            <Skeleton className="w-24" />
          </span>
        )}
      </div>
      <div className="flex flex-1 flex-col overflow-y-auto">
        <OnboardingChecklist />
        {isPending ? (
          <SkeletonRows label="Loading environments and their scores" rows={3} columns={7} gridClassName={`${GRID} ${NARROW.grid}`} narrowColumns={NARROW.keep.length} />
        ) : (
          <ResourceTable
            label="Environments"
            columns={columns}
            data={rows}
            grid={GRID}
        narrow={NARROW}
            getRowId={(r) => r.id}
            groupOf={groupOf}
            groups={GROUPS}
            onOpen={(r) => router.push(`/env/${r.id}`)}
            initialSorting={[{ id: "score", desc: false }]}
            empty={
              <EmptyState
                icon={<ServerIcon />}
                title="No environments you can see"
                description={
                  canManageEnvs
                    ? "An environment is a Docker host Rampart manages: this one through its socket, others over TCP. Add one to see its containers, posture and vulnerabilities here."
                    : "An environment is a Docker host Rampart manages. You don't have a role on any yet: ask an admin to give you one."
                }
                action={canManageEnvs ? { label: "Add an environment", href: "/settings/environments" } : undefined}
              />
            }
          />
        )}
      </div>
    </>
  );
}
