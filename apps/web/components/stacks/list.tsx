"use client";

import type { ComposeAvailability, StackSummary, UnmanagedStack } from "@rampart/shared";
import { Alert, AlertDescription, AlertTitle } from "@rampart/ui/components/alert";
import { Button } from "@rampart/ui/components/button";
import { RollingNumber } from "@rampart/ui/components/rolling-number";
import { WarningText } from "@rampart/ui/components/notice-text";
import { useRowStagger } from "@rampart/ui/hooks/use-row-stagger";
import { cn } from "@rampart/ui/lib/utils";
import { FOCUS_ROW } from "@rampart/ui/lib/focus";
import { useQuery } from "@tanstack/react-query";
import { LayersIcon, PlusIcon, ShieldAlertIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { RelativeTime } from "@/components/relative-time";
import { PageHeader } from "@/components/shell/page-header";
import { useCan } from "@/lib/permissions";
import { stacksQuery } from "@/lib/stacks";
import { JobLabel, StackStatusLabel } from "./status";
import { EmptyState } from "@/components/empty-state";

const GRID = "grid-cols-[minmax(10rem,1.4fr)_9rem_6rem_5rem_minmax(8rem,1fr)_minmax(9rem,1fr)]";
/** Phone (below md): name, status and containers; the detail has the rest. */
const NARROW_GRID = "max-md:grid-cols-[minmax(0,1fr)_6rem_4.5rem]";
const WIDE = "max-md:hidden";

interface StackList {
  stacks: StackSummary[];
  unmanaged: UnmanagedStack[];
  dockerAvailable: boolean;
  compose: ComposeAvailability;
}

function isTyping(target: EventTarget | null) {
  return Boolean((target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable=true], [role=dialog]"));
}

export function StackListView({ envId, initial }: { envId: string; initial: StackList }) {
  const router = useRouter();
  const canManage = useCan("stacks:manage", envId);
  const { data } = useQuery({ ...stacksQuery(envId), initialData: initial });
  const { stacks, unmanaged, dockerAvailable, compose } = data;
  const running = stacks.filter((s) => s.status === "running").length;
  const changed = stacks.filter((s) => s.changedSinceDeploy).length;
  const overridden = stacks.filter((s) => s.overridden).length;
  const stagger = useRowStagger();

  // n: new stack.
  useEffect(() => {
    if (!canManage) return;
    function onKey(event: KeyboardEvent) {
      if (event.key !== "n" || event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      event.preventDefault();
      router.push(`/env/${envId}/stacks/new`);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canManage, envId, router]);

  return (
    <>
      <PageHeader title="Stacks">
        {canManage && (
          <Button size="sm" render={<Link href={`/env/${envId}/stacks/new`} />} nativeButton={false}>
            <PlusIcon data-icon="inline-start" />
            New stack
            <kbd className="ml-1 font-mono text-[10px] max-md:hidden text-primary-foreground/70">N</kbd>
          </Button>
        )}
      </PageHeader>

      <div className="flex h-9 shrink-0 items-center gap-5 border-b border-row-divider px-4 text-xs text-muted-foreground">
        <span>
          <RollingNumber value={stacks.length} className="font-medium text-foreground" /> managed
        </span>
        <span>
          <RollingNumber value={running} className="font-medium text-foreground" /> running
        </span>
        {changed > 0 && (
          <span>
            <RollingNumber value={changed} className="font-medium text-foreground" /> changed since deploy
          </span>
        )}
        {overridden > 0 && (
          <span>
            <RollingNumber value={overridden} className="font-medium text-foreground" /> past their policy
          </span>
        )}
        <span>
          <RollingNumber value={unmanaged.length} className="font-medium text-foreground" /> not managed by Rampart
        </span>
        <span className="ml-auto">
          {compose.available ? (
            <>
              docker compose <span className="font-mono">{compose.version}</span>
            </>
          ) : (
            <WarningText as="span">docker compose not installed</WarningText>
          )}
        </span>
      </div>

      {(!compose.available || !dockerAvailable) && (
        <div className="flex flex-col gap-2 border-b border-border p-4">
          {!dockerAvailable && (
            <Alert variant="destructive">
              <AlertTitle>Docker is unreachable</AlertTitle>
              <AlertDescription>Stack status is unknown until the environment is back online.</AlertDescription>
            </Alert>
          )}
          {!compose.available && (
            <Alert>
              <AlertTitle>docker compose isn&apos;t installed where Rampart runs</AlertTitle>
              <AlertDescription>
                Stacks can be created and edited, but not deployed. Install the docker CLI with the compose plugin, or
                set <span className="font-mono">DOCKER_CLI</span>.
              </AlertDescription>
            </Alert>
          )}
        </div>
      )}

      <div className="flex-1 overflow-auto" role="grid" aria-label="Stacks">
        <div className="min-w-fit">
        <div role="row" className={cn("sticky top-0 z-10 grid h-8 touch:h-11 items-center gap-3 border-b border-border material-bar px-4 text-xs text-muted-foreground", GRID, NARROW_GRID)}>
          <div role="columnheader">Name</div>
          <div role="columnheader">Status</div>
          <div role="columnheader">
            Containers
          </div>
          <div role="columnheader" className={WIDE}>
            Services
          </div>
          <div role="columnheader" className={WIDE}>
            Deployed
          </div>
          <div role="columnheader" className={WIDE}>
            Last operation
          </div>
        </div>

        <div role="rowgroup">
          {stacks.map((s, i) => (
            <Link
              key={s.id}
              href={`/env/${envId}/stacks/${s.id}`}
              role="row"
              style={stagger(i).style}
              className={cn(
                "grid h-10 touch:h-11 items-center gap-3 border-b border-row-divider px-4 text-sm hover:bg-group-header/60",
                FOCUS_ROW,
                GRID,
                NARROW_GRID,
                stagger(i).className,
              )}
            >
              <div role="gridcell" className="flex min-w-0 items-center gap-2">
                <span className="truncate font-mono text-[13px] text-foreground">{s.name}</span>
                {s.containsSelf && <span className="text-xs text-muted-foreground max-md:hidden">· this Rampart</span>}
                {s.changedSinceDeploy && <WarningText as="span" className="shrink-0 text-xs">changed</WarningText>}
                {s.overridden && (
                  <span className="flex shrink-0 items-center gap-1 text-xs text-foreground" title={`Past policy ${s.policy}: see the stack for the reason`}>
                    <ShieldAlertIcon aria-hidden="true" className="size-3" />
                    <span className="max-md:sr-only">policy overridden</span>
                  </span>
                )}
              </div>
              <div role="gridcell">
                <StackStatusLabel status={s.status} job={s.lastJob} />
              </div>
              <div role="gridcell" className="font-mono text-xs text-muted-foreground tabular-nums">
                {s.containers.running}/{s.containers.total}
              </div>
              <div role="gridcell" className={cn("text-xs text-muted-foreground tabular-nums", WIDE)}>
                {s.services}
              </div>
              <div role="gridcell" className={cn("text-xs text-muted-foreground", WIDE)}>
                <RelativeTime iso={s.deployedAt} fallback="never" />
              </div>
              <div role="gridcell" className={cn("truncate text-xs", WIDE)}>
                {s.lastJob ? <JobLabel job={s.lastJob} /> : <span className="text-muted-foreground">none</span>}
              </div>
            </Link>
          ))}
        </div>

        {unmanaged.length > 0 && (
          <div role="rowgroup">
            <div className="flex h-8 items-center gap-2 bg-group-header px-4 text-xs font-medium text-muted-foreground">
              Not managed by Rampart
              <span className="font-normal max-md:hidden">· compose projects started elsewhere, read-only</span>
            </div>
            {unmanaged.map((u, i) => (
              <div
                key={u.name}
                role="row"
                style={stagger(stacks.length + i).style}
                className={cn("grid h-10 touch:h-11 items-center gap-3 border-b border-row-divider px-4 text-sm", GRID, NARROW_GRID, stagger(stacks.length + i).className)}
              >
                <div role="gridcell" className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-mono text-[13px] text-foreground">{u.name}</span>
                  {u.containsSelf && <span className="text-xs text-muted-foreground max-md:hidden">· this Rampart</span>}
                </div>
                <div role="gridcell">
                  <StackStatusLabel status={u.status} />
                </div>
                <div role="gridcell" className="font-mono text-xs text-muted-foreground tabular-nums">
                  {u.containers.running}/{u.containers.total}
                </div>
                <div role="gridcell" className={cn("text-xs text-muted-foreground", WIDE)}>-</div>
                <div role="gridcell" className={cn("text-xs text-muted-foreground", WIDE)}>-</div>
                <div role="gridcell" className={cn("text-xs", WIDE)}>
                  <Link href={`/env/${envId}/containers`} className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
                    View containers
                  </Link>
                </div>
              </div>
            ))}
          </div>
        )}
        </div>
        {stacks.length === 0 && (
          <EmptyState
            icon={<LayersIcon />}
            title="No stacks yet"
            description={
              <>
                A stack is a compose file Rampart deploys for you, checking it against the policy first and keeping every deploy&apos;s output.
                {canManage ? "" : " An admin can create one."}
              </>
            }
            action={canManage ? { label: "Create a stack", href: `/env/${envId}/stacks/new` } : undefined}
          />
        )}
      </div>
    </>
  );
}
