"use client";

import type { EnvironmentView, HostInfo } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { RollingNumber } from "@rampart/ui/components/rolling-number";
import { SkeletonRows } from "@rampart/ui/components/skeleton";
import { Spinner } from "@rampart/ui/components/spinner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCwIcon } from "lucide-react";
import Link from "next/link";
import { useMemo } from "react";
import { RelativeTime } from "@/components/relative-time";
import { AuditPanel } from "@/components/audit/audit-panel";
import { OnboardingChecklist } from "@/components/dashboard/checklist";
import { PostureTrendPanel } from "@/components/dashboard/trend-charts";
import { WhatChanged } from "@/components/dashboard/what-changed";
import { OverviewPosture } from "@/components/posture/overview-posture";
import { PageHeader } from "@/components/shell/page-header";
import { useCan } from "@/lib/permissions";
import { containersQuery } from "@/lib/containers";
import { environmentApi, environmentKeys, environmentQuery, formatBytes } from "@/lib/environments";
import { vulnSummaryQuery } from "@/lib/vulnerabilities";
import { ConnectionError } from "./connection-error";
import { EnvironmentStatusLabel } from "./status";

/** On touch, a link in a stat value takes a full 44px line: wrapped, the lines stay a tap apart. */
const touchLine = "touch:inline-flex touch:min-h-11 touch:items-center";

/**
 * Counted from the live container list (Docker, refetched the moment the API
 * sees a container event), not the last health check: the overview never says
 * "0 running" just after containers started. Until the list loads, and for
 * someone who can't read containers, the health check's counts stand in.
 */
function ContainerCounts({ envId, host }: { envId: string; host: HostInfo }) {
  const canRead = useCan("containers:read", envId);
  const { data: containers } = useQuery({ ...containersQuery(envId), enabled: canRead });
  const live = useMemo(() => {
    if (!containers) return null;
    let running = 0;
    let paused = 0;
    for (const c of containers) {
      if (c.state === "paused") paused++;
      else if (c.state === "running" || c.state === "restarting") running++;
    }
    return { running, paused, stopped: containers.length - running - paused };
  }, [containers]);
  const { running, paused, stopped } = live ?? host.containers;
  const base = `/env/${envId}/containers`;
  const link = "hover:text-foreground hover:underline underline-offset-4";
  return (
    <div className="flex flex-col gap-0.5 border-r border-border px-4 py-3 touch:gap-0 touch:py-1">
      <dt className="text-xs text-muted-foreground touch:flex touch:min-h-11 touch:items-center">
        <Link href={base} className={link}>
          Containers
        </Link>
      </dt>
      <dd className="flex items-baseline gap-1.5 touch:min-h-11 touch:items-center">
        <Link href={`${base}?filter=running`} className={`text-base font-medium tabular-nums text-foreground hover:underline underline-offset-4 ${touchLine}`}>
          <RollingNumber value={running} />
        </Link>
        <span className="text-xs text-muted-foreground">
          <Link href={`${base}?filter=running`} className={`${link} ${touchLine}`}>
            running
          </Link>{" "}
          ·{" "}
          <Link href={`${base}?filter=stopped`} className={`${link} ${touchLine}`}>
            {stopped} stopped
          </Link>
          {paused > 0 && ` · ${paused} paused`}
        </span>
      </dd>
    </div>
  );
}

/** Distinct critical CVEs (not accepted) across in-use images: "3 · in 2 images". */
function CriticalCves({ envId }: { envId: string }) {
  const { data } = useQuery(vulnSummaryQuery(envId));
  const href = `/env/${envId}/vulnerabilities`;
  const link = "hover:text-foreground hover:underline underline-offset-4";
  const c = data?.critical;
  return (
    <div className="flex flex-col gap-0.5 border-r border-border px-4 py-3 touch:gap-0 touch:py-1">
      <dt className="text-xs text-muted-foreground touch:flex touch:min-h-11 touch:items-center">
        <Link href={href} className={link}>
          Critical CVEs
        </Link>
      </dt>
      <dd className="flex items-baseline gap-1.5 touch:min-h-11 touch:items-center">
        {!data || !c ? (
          <span className="text-base font-medium text-muted-foreground">—</span>
        ) : (
          <>
            <Link href={href} className={`text-base font-medium tabular-nums hover:underline underline-offset-4 ${touchLine} ${c.count > 0 ? "text-severity-critical" : "text-foreground"}`}>
              <RollingNumber value={c.count} />
            </Link>
            <span className="text-xs text-muted-foreground">
              {c.count > 0 ? `in ${c.images} ${c.images === 1 ? "image" : "images"}` : "in images in use"}
              {data.unscannedInUse > 0 && ` · ${data.unscannedInUse} not scanned`}
              {data.initial && ` · scanning ${data.initial.done}/${data.initial.total}`}
            </span>
          </>
        )}
      </dd>
    </div>
  );
}

function SummaryStrip({ envId, host }: { envId: string; host: HostInfo }) {
  const canScans = useCan("scans:read", envId);
  // Counts roll when they change; a size is text ("7.5 GiB") and is shown as it is.
  const cells: { label: string; value: number | string; detail?: string }[] = [
    { label: "Images", value: host.images },
    { label: "CPUs", value: host.cpus },
    { label: "Memory", value: formatBytes(host.memoryBytes) },
  ];
  return (
    <dl className={`grid grid-cols-2 border-b border-border ${canScans ? "md:grid-cols-5" : "md:grid-cols-4"}`}>
      <ContainerCounts envId={envId} host={host} />
      {canScans && <CriticalCves envId={envId} />}
      {cells.map((cell) => (
        <div key={cell.label} className="flex flex-col gap-0.5 border-r border-border px-4 py-3 last:border-r-0">
          <dt className="text-xs text-muted-foreground">{cell.label}</dt>
          <dd className="flex items-baseline gap-1.5">
            <span className="text-base font-medium tabular-nums text-foreground">
              {typeof cell.value === "number" ? <RollingNumber value={cell.value} /> : cell.value}
            </span>
            {cell.detail && <span className="text-xs text-muted-foreground">{cell.detail}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function DetailRows({ rows }: { rows: { label: string; value: React.ReactNode; mono?: boolean }[] }) {
  return (
    <section aria-labelledby="host-heading">
      <h2 id="host-heading" className="flex h-8 items-center bg-group-header px-4 text-xs font-medium text-muted-foreground">
        Host
      </h2>
      <dl>
        {rows.map((row) => (
          <div key={row.label} className="flex h-10 touch:h-11 items-center gap-4 border-b border-row-divider px-4 text-sm">
            <dt className="w-40 shrink-0 text-muted-foreground">{row.label}</dt>
            <dd className={row.mono ? "truncate font-mono text-xs text-foreground" : "truncate text-foreground"}>
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function EnvironmentOverview({ initial, canManage }: { initial: EnvironmentView; canManage: boolean }) {
  const queryClient = useQueryClient();
  const { data: env } = useQuery({ ...environmentQuery(initial.id), initialData: initial });
  const check = useMutation({
    mutationFn: () => environmentApi.check(env.id),
    onSuccess: ({ environment }) => {
      queryClient.setQueryData(environmentKeys.detail(env.id), environment);
      void queryClient.invalidateQueries({ queryKey: environmentKeys.list() });
    },
  });

  const health = env.health;
  const host = health?.host ?? null;
  const canReadAudit = useCan("audit:read");
  const canPosture = useCan("posture:read", env.id);

  return (
    <>
      <PageHeader title="Overview">
        <EnvironmentStatusLabel status={env.status} />
        {health && (
          <span className="text-xs text-muted-foreground">
            Checked <RelativeTime iso={health.checkedAt} />
          </span>
        )}
        <Button variant="secondary" size="sm" onClick={() => check.mutate()} disabled={check.isPending}>
          {check.isPending ? <Spinner data-icon="inline-start" /> : <RefreshCwIcon data-icon="inline-start" />}
          Check now
        </Button>
      </PageHeader>

      <div className="flex flex-1 flex-col overflow-y-auto">
        <OnboardingChecklist />
        <div className="flex items-baseline gap-2 px-4 pt-4 pb-3">
          <span className="font-mono text-sm text-foreground">{env.name}</span>
          <span className="text-xs text-muted-foreground">
            {env.endpointKind === "agent" ? "Agent" : env.endpointKind === "socket" ? "Docker socket" : "TCP"} · last seen{" "}
            <RelativeTime iso={env.lastSeenAt} />
          </span>
        </div>

        {!health && (
          <SkeletonRows label="Checking the connection to this environment" rows={3} columns={2} className="border-t border-border" />
        )}

        {health?.error && (
          <div className="px-4 pb-4">
            <ConnectionError error={health.error} showHint={canManage} />
          </div>
        )}

        {host && (
          <>
            <div className="border-t border-border">
              <SummaryStrip envId={env.id} host={host} />
            </div>
            {canPosture && <OverviewPosture envId={env.id} />}
            {canPosture && <PostureTrendPanel envId={env.id} />}
            <WhatChanged envId={env.id} createdAt={env.createdAt} />
            <DetailRows
              rows={[
                { label: "Docker version", value: host.dockerVersion, mono: true },
                { label: "API version", value: host.apiVersion, mono: true },
                { label: "Operating system", value: host.os },
                { label: "Kernel", value: host.kernel, mono: true },
                { label: "Architecture", value: host.architecture, mono: true },
                ...(canManage && env.endpoint ? [{ label: "Endpoint", value: env.endpoint, mono: true }] : []),
                ...(health?.latencyMs != null ? [{ label: "Latency", value: `${health.latencyMs} ms`, mono: true }] : []),
              ]}
            />
          </>
        )}

        {canReadAudit && (
          <section aria-labelledby="activity-heading" className="mt-4">
            <h2 id="activity-heading" className="flex h-8 items-center bg-group-header px-4 text-xs font-medium text-muted-foreground">
              Recent activity
            </h2>
            <AuditPanel filters={{ env: env.id }} limit={8} moreHref={`/audit?env=${env.id}`} />
          </section>
        )}
      </div>
    </>
  );
}
