"use client";

import type { ContainerStatsLite, ContainerSummary } from "@rampart/shared";
import { Input } from "@rampart/ui/components/input";
import { Toggle } from "@rampart/ui/components/toggle";
import { ToggleGroup, ToggleGroupItem } from "@rampart/ui/components/toggle-group";
import { useQuery } from "@tanstack/react-query";
import { BoxIcon, LayersIcon, SearchIcon } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { ListKeys, SelectButton } from "@/components/bulk/bar";
import { useBulk } from "@/components/bulk/provider";
import { EmptyState } from "@/components/empty-state";
import { isTypingTarget, type NarrowColumns, ResourceTable, resourceColumns } from "@/components/resources/resource-table";
import { PageHeader } from "@/components/shell/page-header";
import { useCan } from "@/lib/permissions";
import { useSelection } from "@/lib/selection";
import { containerStatsQuery, containersQuery, formatPorts, isRunning } from "@/lib/containers";
import { formatBytes } from "@/lib/environments";
import { ContainerActionsMenu, useContainerActions } from "./actions";
import { ContainersBulkBar } from "./bulk-bar";
import { ContainerStateLabel } from "./status";

export const CONTAINER_FILTERS = ["all", "running", "stopped", "unhealthy"] as const;
export type ContainerFilter = (typeof CONTAINER_FILTERS)[number];

const FILTER_LABEL: Record<ContainerFilter, string> = {
  all: "All",
  running: "Running",
  stopped: "Stopped",
  unhealthy: "Unhealthy",
};

const matchesFilter: Record<ContainerFilter, (c: ContainerSummary) => boolean> = {
  all: () => true,
  running: isRunning,
  stopped: (c) => !isRunning(c),
  unhealthy: (c) => c.health === "unhealthy",
};

type Row = ContainerSummary & { stats: ContainerStatsLite | undefined };

/** The state as Docker last said it, or the action on its way ("Stopping…"). */
function StateCell({ container }: { container: Row }) {
  const single = useContainerActions()?.transit(container.id) ?? null;
  const transit = useBulk().transit(container.id) ?? single;
  return <ContainerStateLabel state={container.state} health={container.health} transit={transit} />;
}

const helper = resourceColumns<Row>();

const columns = helper.columns([
  helper.accessor("state", {
    header: "Status",
    sortFn: "alphanumeric",
    cell: (info) => <StateCell container={info.row.original} />,
  }),
  helper.accessor("name", {
    header: "Name",
    sortFn: "alphanumeric",
    cell: (info) => <span className="truncate font-mono text-xs text-foreground">{info.getValue()}</span>,
  }),
  helper.accessor("image", {
    header: "Image",
    sortFn: "alphanumeric",
    cell: (info) => <span className="truncate font-mono text-xs text-muted-foreground">{info.getValue()}</span>,
  }),
  helper.accessor((row) => row.stack ?? "", {
    id: "stack",
    header: "Stack",
    sortFn: "alphanumeric",
    cell: (info) => <span className="truncate text-muted-foreground">{info.getValue() || "—"}</span>,
  }),
  helper.accessor((row) => formatPorts(row.ports), {
    id: "ports",
    header: "Ports",
    enableSorting: false,
    cell: (info) => <span className="truncate font-mono text-xs text-muted-foreground">{info.getValue() || "—"}</span>,
  }),
  helper.accessor("status", {
    header: "Uptime",
    enableSorting: false,
    cell: (info) => <span className="truncate text-muted-foreground">{info.getValue().replace(/\s*\((healthy|unhealthy|health: starting)\)/, "")}</span>,
  }),
  helper.accessor((row) => row.stats?.cpuPercent ?? -1, {
    id: "cpu",
    header: "CPU",
    sortFn: "basic",
    cell: (info) => {
      const v = info.row.original.stats?.cpuPercent;
      return <span className="font-mono text-xs tabular-nums text-muted-foreground">{v == null ? "—" : `${v.toFixed(1)}%`}</span>;
    },
  }),
  helper.accessor((row) => row.stats?.memoryUsed ?? -1, {
    id: "memory",
    header: "Memory",
    sortFn: "basic",
    cell: (info) => {
      const s = info.row.original.stats;
      return <span className="font-mono text-xs tabular-nums text-muted-foreground">{s ? formatBytes(s.memoryUsed) : "—"}</span>;
    },
  }),
  helper.display({
    id: "actions",
    header: () => <span className="sr-only">Actions</span>,
    cell: (info) => <ContainerActionsMenu container={info.row.original} />,
  }),
]);

/** Column widths (grid template), in column order. */
const GRID = "grid-cols-[9.5rem_minmax(8.5rem,1.2fr)_minmax(8.5rem,1.4fr)_minmax(6rem,7rem)_minmax(6rem,1fr)_7.5rem_4rem_5rem_2.5rem]";

/** Phone (below md): state, name and CPU; the detail has the rest, and its actions. */
const NARROW: NarrowColumns = { keep: ["state", "name", "cpu"], grid: "max-md:grid-cols-[6.5rem_minmax(0,1fr)_3.5rem]" };

const emptyRows: Row[] = [];

const NO_STACK = "No stack";
const stackOf = (c: Row) => c.stack ?? NO_STACK;
/** One section without a header: the list as it is. */
const UNGROUPED = [""];
const ungrouped = () => "";

export function ContainerList({ envId, initial }: { envId: string; initial: ContainerSummary[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const filterParam = searchParams.get("filter");
  const filter: ContainerFilter = CONTAINER_FILTERS.includes(filterParam as ContainerFilter) ? (filterParam as ContainerFilter) : "all";
  const [search, setSearch] = useState("");
  const canCreateStack = useCan("stacks:manage", envId);
  const [groupByStack, setGroupByStack] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  // Offered to whoever may start or stop containers; on a read-only agent the bar says why it can't.
  const canSelect = useCan("containers:operate", envId);
  const picked = useSelection();
  const selection = canSelect ? picked : undefined;

  const { data: containers } = useQuery({ ...containersQuery(envId), initialData: initial });
  const { data: stats } = useQuery(containerStatsQuery(envId));

  const counts = useMemo(
    () => Object.fromEntries(CONTAINER_FILTERS.map((f) => [f, containers.filter(matchesFilter[f]).length])) as Record<ContainerFilter, number>,
    [containers],
  );

  const data = useMemo<Row[]>(() => {
    const q = search.trim().toLowerCase();
    const rows = containers
      .filter(matchesFilter[filter])
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.image.toLowerCase().includes(q))
      .map((c) => ({ ...c, stats: stats?.stats[c.id] }));
    return rows.length ? rows : emptyRows;
  }, [containers, stats, filter, search]);

  // Optional grouping by compose project, the containers of none last.
  const groups = useMemo(
    () => (groupByStack ? [...new Set(data.map(stackOf))].sort((a, b) => (a === NO_STACK ? 1 : b === NO_STACK ? -1 : a.localeCompare(b))) : UNGROUPED),
    [groupByStack, data],
  );

  function setFilter(next: ContainerFilter) {
    const params = new URLSearchParams(searchParams);
    if (next === "all") params.delete("filter");
    else params.set("filter", next);
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }

  // "/" focuses the search, Esc clears it. The table has the rest (j/k, Enter, x).
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape" && document.activeElement === searchRef.current) {
        setSearch("");
        searchRef.current?.blur();
      } else if (event.key === "/" && !isTypingTarget(event.target)) {
        event.preventDefault();
        searchRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      <PageHeader title="Containers">
        <ListKeys selectable={canSelect} />
      </PageHeader>

      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        <ToggleGroup
          value={[filter]}
          onValueChange={(v: string[]) => v[0] && setFilter(v[0] as ContainerFilter)}
          variant="outline"
          size="sm"
          aria-label="Filter containers"
        >
          {CONTAINER_FILTERS.map((f) => (
            <ToggleGroupItem key={f} value={f}>
              {FILTER_LABEL[f]}
              <span className="text-xs tabular-nums text-muted-foreground">{counts[f]}</span>
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <div className="relative w-full md:ml-auto md:w-64">
          <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={searchRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name or image  /"
            aria-label="Search containers"
            className="h-7 pl-8 text-xs"
          />
        </div>
        <Toggle pressed={groupByStack} onPressedChange={setGroupByStack} variant="outline" size="sm" aria-label="Group by stack">
          <LayersIcon />
          Group by stack
        </Toggle>
        {selection && <SelectButton selection={selection} />}
      </div>

      <ResourceTable
        label="Containers"
        columns={columns}
        data={data}
        grid={GRID}
        narrow={NARROW}
        getRowId={(c) => c.id}
        groupOf={groupByStack ? stackOf : ungrouped}
        groups={groups}
        onOpen={(c) => router.push(`/env/${envId}/containers/${c.id}`)}
        initialSorting={[{ id: "name", desc: false }]}
        resetKey={search}
        selection={selection}
        nameOf={(c) => c.name}
        bar={selection && <ContainersBulkBar envId={envId} selection={selection} rows={data} />}
        empty={
          containers.length === 0 ? (
            <EmptyState
              icon={<BoxIcon />}
              title="No containers yet"
              description="Containers running on this host show up here, read live from Docker, with their state, ports and resource use. Deploy a stack from a compose file to start some."
              action={canCreateStack ? { label: "Create a stack", href: `/env/${envId}/stacks/new` } : undefined}
            />
          ) : (
            <EmptyState
              title="Nothing matches"
              description={`None of the ${containers.length} containers match the current filter${search.trim() ? " and search" : ""}.`}
              action={{
                label: "Show all containers",
                onClick: () => {
                  setSearch("");
                  setFilter("all");
                },
              }}
            />
          )
        }
      />
    </>
  );
}
