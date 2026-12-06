"use client";

import type { ContainerStatsLite, ContainerSummary } from "@rampart/shared";
import { Input } from "@rampart/ui/components/input";
import { Toggle } from "@rampart/ui/components/toggle";
import { ToggleGroup, ToggleGroupItem } from "@rampart/ui/components/toggle-group";
import { useRowStagger } from "@rampart/ui/hooks/use-row-stagger";
import { cn } from "@rampart/ui/lib/utils";
import {
  createColumnHelper,
  createSortedRowModel,
  rowSortingFeature,
  type SortingState,
  sortFn_alphanumeric,
  sortFn_basic,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownIcon, ArrowUpIcon, BoxIcon, LayersIcon, SearchIcon } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { EmptyState } from "@/components/empty-state";
import { type NarrowColumns, narrowHidden } from "@/components/resources/resource-table";
import { PageHeader } from "@/components/shell/page-header";
import { useCan } from "@/lib/permissions";
import { containerStatsQuery, containersQuery, formatPorts, isRunning } from "@/lib/containers";
import { formatBytes } from "@/lib/environments";
import { ContainerActionsMenu } from "./actions";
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

const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: { alphanumeric: sortFn_alphanumeric, basic: sortFn_basic },
});
const helper = createColumnHelper<typeof features, Row>();

const columns = helper.columns([
  helper.accessor("state", {
    header: "Status",
    sortFn: "alphanumeric",
    cell: (info) => <ContainerStateLabel state={info.row.original.state} health={info.row.original.health} />,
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
const GRID = "grid-cols-[9.5rem_minmax(9rem,1.2fr)_minmax(9rem,1.4fr)_7rem_minmax(7rem,1fr)_8rem_4.5rem_5.5rem_2.5rem]";

/** Phone (below md): state, name and CPU; the detail has the rest, and its actions. */
const NARROW: NarrowColumns = { keep: ["state", "name", "cpu"], grid: "max-md:grid-cols-[6.5rem_minmax(0,1fr)_3.5rem]" };

const emptyRows: Row[] = [];

function isTypingTarget(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  return Boolean(el?.closest("input, textarea, select, [contenteditable=true], [role=dialog], [role=menu]"));
}

export function ContainerList({ envId, initial }: { envId: string; initial: ContainerSummary[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const filterParam = searchParams.get("filter");
  const filter: ContainerFilter = CONTAINER_FILTERS.includes(filterParam as ContainerFilter) ? (filterParam as ContainerFilter) : "all";
  const [search, setSearch] = useState("");
  const canCreateStack = useCan("stacks:manage", envId);
  const [groupByStack, setGroupByStack] = useState(false);
  const [sorting, setSorting] = useState<SortingState>([{ id: "name", desc: false }]);
  const [cursor, setCursor] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const stagger = useRowStagger();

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

  const table = useTable({
    features,
    columns,
    data,
    getRowId: (row) => row.id,
    state: { sorting },
    onSortingChange: setSorting,
  });
  const sortedRows = table.getRowModel().rows;

  // Optional grouping by compose project, preserving the sort inside each group.
  const sections = useMemo(() => {
    if (!groupByStack) return [{ stack: null as string | null, rows: sortedRows }];
    const groups = new Map<string, typeof sortedRows>();
    for (const row of sortedRows) {
      const key = row.original.stack ?? "";
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    return [...groups.entries()]
      .sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)))
      .map(([stack, rows]) => ({ stack: stack || "No stack", rows }));
  }, [groupByStack, sortedRows]);
  const flat = useMemo(() => sections.flatMap((s) => s.rows), [sections]);
  const active = Math.min(cursor, Math.max(flat.length - 1, 0));

  function setFilter(next: ContainerFilter) {
    const params = new URLSearchParams(searchParams);
    if (next === "all") params.delete("filter");
    else params.set("filter", next);
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }

  const open = (id: string) => router.push(`/env/${envId}/containers/${id}`);

  // j/k move, Enter opens, "/" focuses search, Esc clears it.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape" && document.activeElement === searchRef.current) {
        setSearch("");
        searchRef.current?.blur();
        return;
      }
      if (isTypingTarget(event.target)) return;
      if (event.key === "/") {
        event.preventDefault();
        searchRef.current?.focus();
      } else if (event.key === "j" || event.key === "ArrowDown") {
        event.preventDefault();
        setCursor((c) => Math.min(c + 1, flat.length - 1));
      } else if (event.key === "k" || event.key === "ArrowUp") {
        event.preventDefault();
        setCursor((c) => Math.max(c - 1, 0));
      } else if (event.key === "Enter" && flat[active]) {
        event.preventDefault();
        open(flat[active].id);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  useEffect(() => {
    rowRefs.current[active]?.scrollIntoView({ block: "nearest" });
  }, [active]);

  let index = -1;
  return (
    <>
      <PageHeader title="Containers">
        <span className="max-md:hidden text-xs text-muted-foreground">
          <kbd className="font-mono">j</kbd>/<kbd className="font-mono">k</kbd> to move, <kbd className="font-mono">↵</kbd> to open
        </span>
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
            onChange={(e) => {
              setSearch(e.target.value);
              setCursor(0);
            }}
            placeholder="Search name or image  /"
            aria-label="Search containers"
            className="h-7 pl-8 text-xs"
          />
        </div>
        <Toggle pressed={groupByStack} onPressedChange={setGroupByStack} variant="outline" size="sm" aria-label="Group by stack">
          <LayersIcon />
          Group by stack
        </Toggle>
      </div>

      <div className="flex-1 overflow-auto" role="grid" aria-label="Containers" aria-rowcount={flat.length}>
        {/* As wide as the columns need: on a narrow screen the list scrolls sideways in its box. */}
        <div className="min-w-fit">
        <div role="row" className={cn("sticky top-0 z-10 grid h-8 touch:h-11 items-center gap-3 border-b border-border material-bar px-4 text-xs text-muted-foreground", GRID, NARROW.grid)}>
          {table.getHeaderGroups()[0]?.headers.map((header) => {
            const sortable = header.column.getCanSort();
            const dir = header.column.getIsSorted();
            return (
              <div key={header.id} role="columnheader" className={narrowHidden(NARROW, header.column.id)} aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : undefined}>
                {sortable ? (
                  <button type="button" onClick={header.column.getToggleSortingHandler()} className="inline-flex items-center gap-1 hover:text-foreground">
                    <table.FlexRender header={header} />
                    {dir === "asc" && <ArrowUpIcon className="size-3" />}
                    {dir === "desc" && <ArrowDownIcon className="size-3" />}
                  </button>
                ) : (
                  <table.FlexRender header={header} />
                )}
              </div>
            );
          })}
        </div>

        {sections.map((section) => (
          <div key={section.stack ?? "all"} role="rowgroup">
            {section.stack !== null && (
              <div className="flex h-8 items-center gap-2 bg-group-header px-4 text-xs font-medium text-muted-foreground">
                {section.stack}
                <span className="tabular-nums">{section.rows.length}</span>
              </div>
            )}
            {section.rows.map((row) => {
              index += 1;
              const i = index;
              const enter = stagger(i);
              return (
                <div
                  key={row.id}
                  style={enter.style}
                  ref={(el) => {
                    rowRefs.current[i] = el;
                  }}
                  role="row"
                  aria-selected={i === active}
                  tabIndex={-1}
                  onClick={() => open(row.original.id)}
                  onMouseMove={() => i !== active && setCursor(i)}
                  className={cn(
                    "grid h-10 touch:h-11 cursor-pointer items-center gap-3 border-b border-row-divider px-4 text-sm",
                    GRID,
                    NARROW.grid,
                    enter.className,
                    i === active ? "bg-primary-subtle" : "hover:bg-group-header/60",
                  )}
                >
                  {row.getAllCells().map((cell) => (
                    <div key={cell.id} role="gridcell" className={cn("flex min-w-0 items-center", narrowHidden(NARROW, cell.column.id))}>
                      <table.FlexRender cell={cell} />
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        ))}
        </div>
        {flat.length === 0 &&
          (containers.length === 0 ? (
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
          ))}
      </div>
    </>
  );
}
