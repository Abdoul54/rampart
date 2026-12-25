"use client";

import type { ImageVulnRow } from "@rampart/shared";
import { Spinner } from "@rampart/ui/components/spinner";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@rampart/ui/components/toggle-group";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMemo } from "react";
import { RelativeTime } from "@/components/relative-time";
import { type NarrowColumns, resourceColumns, ResourceTable, RowLink } from "@/components/resources/resource-table";
import { ResourcesUnavailable } from "@/components/resources/unavailable";
import { PageHeader } from "@/components/shell/page-header";
import { useHostChange, useMe } from "@/lib/permissions";
import {
  imageName,
  VULN_SEVERITY_LABEL,
  vulnerabilitiesQuery,
  vulnImageHref,
} from "@/lib/vulnerabilities";
import { noun, sentence } from "@/lib/words";
import { CountCell, ScanStatusLabel } from "./parts";
import { WaitingScans } from "./waiting-scans";
import { EmptyState } from "@/components/empty-state";
import { ScannerDbNotice } from "./db-notice";
import { SkeletonRows } from "@rampart/ui/components/skeleton";
import { RollingNumber } from "@rampart/ui/components/rolling-number";
import { ErrorText, WarningText } from "@rampart/ui/components/notice-text";
import { StripSkeleton } from "@/components/strip-skeleton";
import { BugIcon } from "lucide-react";

const NO_VULNS = "No known vulnerabilities";
const NOT_SCANNED = "Not scanned";
const GROUPS = [
  ...(["critical", "high", "medium", "low", "unknown"] as const).map(
    (s) => VULN_SEVERITY_LABEL[s],
  ),
  NO_VULNS,
  NOT_SCANNED,
];
const groupOf = (r: ImageVulnRow) =>
  r.worst ? VULN_SEVERITY_LABEL[r.worst] : r.counts ? NO_VULNS : NOT_SCANNED;

const col = resourceColumns<ImageVulnRow>();
const columns = col.columns([
  col.accessor((r) => imageName(r), {
    id: "image",
    header: "Image",
    sortFn: "alphanumeric",
    cell: (info) => {
      const r = info.row.original;
      return (
        <span className="flex min-w-0 items-center gap-2">
          <RowLink className="font-mono text-xs text-foreground">{info.getValue()}</RowLink>
          {r.tags.length > 1 && (
            <span className="shrink-0 text-xs text-muted-foreground">
              +{r.tags.length - 1}
            </span>
          )}
          {(r.secrets ?? 0) > 0 && (
            <WarningText as="span" className="shrink-0 text-xs">
              {r.secrets} {noun(r.secrets ?? 0, "secret")}
            </WarningText>
          )}
        </span>
      );
    },
  }),
  col.accessor("containers", {
    header: "In use",
    sortFn: "basic",
    cell: (info) => {
      const r = info.row.original;
      return r.containers ? (
        <span
          className="text-xs tabular-nums text-foreground"
          title={`${r.runningContainers} running`}
        >
          {r.containers}
        </span>
      ) : (
        <span className="text-xs text-muted-foreground">—</span>
      );
    },
  }),
  col.accessor((r) => r.counts?.critical ?? -1, {
    id: "critical",
    header: "Crit",
    sortFn: "basic",
    cell: (i) => (
      <CountCell value={i.row.original.counts?.critical} severity="critical" />
    ),
  }),
  col.accessor((r) => r.counts?.high ?? -1, {
    id: "high",
    header: "High",
    sortFn: "basic",
    cell: (i) => (
      <CountCell value={i.row.original.counts?.high} severity="high" />
    ),
  }),
  col.accessor((r) => r.counts?.medium ?? -1, {
    id: "medium",
    header: "Med",
    sortFn: "basic",
    cell: (i) => (
      <CountCell value={i.row.original.counts?.medium} severity="medium" />
    ),
  }),
  col.accessor((r) => r.counts?.low ?? -1, {
    id: "low",
    header: "Low",
    sortFn: "basic",
    cell: (i) => (
      <CountCell value={i.row.original.counts?.low} severity="low" />
    ),
  }),
  col.accessor((r) => r.fixable ?? -1, {
    id: "fixable",
    header: "Fixable",
    sortFn: "basic",
    cell: (i) => {
      const r = i.row.original;
      return r.fixable === null ? (
        <span className="text-xs text-muted-foreground">—</span>
      ) : (
        <span className="font-mono text-xs tabular-nums text-foreground">
          {r.fixable}
        </span>
      );
    },
  }),
  col.accessor((r) => r.lastScanAt ?? "", {
    id: "lastScanAt",
    header: "Scanned",
    sortFn: "alphanumeric",
    cell: (i) => (
      <span className="text-xs text-muted-foreground">
        <RelativeTime iso={i.row.original.lastScanAt} fallback="never" />
      </span>
    ),
  }),
  col.accessor("status", {
    header: "Status",
    sortFn: "alphanumeric",
    cell: (i) => (
      <ScanStatusLabel
        status={i.getValue()}
        error={i.row.original.error}
        stale={i.row.original.stale}
      />
    ),
  }),
]);

const GRID =
  "grid-cols-[minmax(14rem,2fr)_3.5rem_3rem_3rem_3rem_3rem_4rem_6rem_7rem]";
/** Phone (below md): what tells rows apart; the detail has the rest. */
const NARROW: NarrowColumns = { keep: ["image", "critical", "high"], grid: "max-md:grid-cols-[minmax(0,1fr)_3rem_3rem]" };

export function VulnerabilitiesView({ envId }: { envId: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const me = useMe();
  const canPull = useHostChange("images:pull", envId).offered;
  const { data, isPending, error } = useQuery(vulnerabilitiesQuery(envId));
  const scope = params.get("show") === "all" ? "all" : "in-use";

  const rows = useMemo(
    () =>
      (data?.images ?? []).filter((r) => scope === "all" || r.containers > 0),
    [data, scope],
  );
  const unscanned = (data?.images ?? []).filter(
    (r) => r.containers > 0 && r.status === "not_scanned",
  ).length;
  const scanning = (data?.images ?? []).filter(
    (r) => r.status === "queued" || r.status === "scanning",
  ).length;
  const canSeeSettings = me.permissions.includes("scans:read");

  if (error)
    return (
      <ResourcesUnavailable title="Vulnerabilities" what="images">
        <WaitingScans envId={envId} />
      </ResourcesUnavailable>
    );
  return (
    <>
      <PageHeader title="Vulnerabilities" />
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-5 gap-y-1 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
        {data ? (
          <>
            <span>
              Critical CVEs{" "}
              <RollingNumber value={data.critical.count} className="font-mono text-sm font-medium text-foreground" />
              {data.critical.count > 0 && (
                <>
                  {" "}
                  · in {data.critical.images}{" "}
                  {noun(data.critical.images, "image")}
                </>
              )}
            </span>
            {data.initial && (
              <span className="inline-flex items-center gap-1.5 text-foreground">
                <Spinner className="size-3" />
                Initial scan: <RollingNumber value={data.initial.done} /> of {data.initial.total}
              </span>
            )}
            {!data.initial && scanning > 0 && (
              <span className="inline-flex items-center gap-1.5 text-foreground">
                <Spinner className="size-3" />
                <RollingNumber value={scanning} /> scanning or queued
              </span>
            )}
            {unscanned > 0 && (
              <span>
                <RollingNumber value={unscanned} className="font-medium text-foreground" />{" "}
                in-use {noun(unscanned, "image")} not scanned
              </span>
            )}
            <span className="ml-auto">
              <ToggleGroup
                value={[scope]}
                onValueChange={(v: string[]) => {
                  const next = new URLSearchParams(params);
                  if (v[0] === "all") next.set("show", "all");
                  else next.delete("show");
                  const qs = next.toString();
                  router.replace(qs ? `${pathname}?${qs}` : pathname, {
                    scroll: false,
                  });
                }}
                variant="outline"
                size="sm"
                aria-label="Images to show"
              >
                <ToggleGroupItem value="in-use">In use</ToggleGroupItem>
                <ToggleGroupItem value="all">All images</ToggleGroupItem>
              </ToggleGroup>
            </span>
          </>
        ) : (
          <StripSkeleton label="Loading the vulnerability summary" />
        )}
      </div>

      <ScannerDbNotice />

      {data?.unavailable && (
        <ErrorText className="border-b border-border px-4 py-2 text-xs">
          Scans can&apos;t run: {sentence(data.unavailable)}{" "}
          {canSeeSettings && (
            <Link
              href="/settings/scanner"
              className="text-foreground underline decoration-primary underline-offset-4 hover:decoration-2"
            >
              Scanner status
            </Link>
          )}
        </ErrorText>
      )}

      {isPending ? (
        <SkeletonRows label="Loading images and their latest scans" rows={6} columns={5} gridClassName={`${GRID} ${NARROW.grid}`} narrowColumns={NARROW.keep.length} />
      ) : (
        <ResourceTable
          label="Images by vulnerability"
          columns={columns}
          data={rows}
          grid={GRID}
        narrow={NARROW}
          getRowId={(r) => r.id}
          groupOf={groupOf}
          groups={GROUPS}
          hrefOf={(r) => vulnImageHref(envId, r.id)}
          initialSorting={[{ id: "critical", desc: true }]}
          empty={
            scope === "all" || (data?.images.length ?? 0) === 0 ? (
              <EmptyState
                icon={<BugIcon />}
                title="No images to scan"
                description="Every image on this host is scanned with Trivy for known vulnerabilities (CVEs), once per image digest, and again when the database updates. Pull an image or deploy a stack, and its scan starts on its own."
                action={canPull ? { label: "Pull an image", href: `/env/${envId}/images?pull=1` } : undefined}
              />
            ) : (
              <EmptyState
                title="No images in use"
                description={`No running or stopped container uses any of the ${data?.images.length ?? 0} images here. Their scans are under All images.`}
                action={{ label: "Show all images", onClick: () => router.replace(`${pathname}?show=all`, { scroll: false }) }}
              />
            )
          }
        />
      )}
    </>
  );
}
