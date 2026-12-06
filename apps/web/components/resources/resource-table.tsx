"use client";

import { useRowStagger } from "@rampart/ui/hooks/use-row-stagger";
import { cn } from "@rampart/ui/lib/utils";
import {
  type ColumnDef,
  type RowData,
  createColumnHelper,
  createSortedRowModel,
  rowSortingFeature,
  type SortingState,
  sortFn_alphanumeric,
  sortFn_basic,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

export const resourceFeatures = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: { alphanumeric: sortFn_alphanumeric, basic: sortFn_basic },
});
export type ResourceFeatures = typeof resourceFeatures;

export function resourceColumns<T extends RowData>() {
  return createColumnHelper<ResourceFeatures, T>();
}

/**
 * The columns a list keeps on a phone (below md): status, name and one key
 * value, so the main information needs no sideways swipe. Tapping a row opens
 * the detail, which has the rest. `grid` is the phone template
 * (`max-md:grid-cols-[...]`), for the kept columns in column order.
 */
export interface NarrowColumns {
  keep: readonly string[];
  grid: string;
}

/** Hides a column below md when the list's phone set doesn't keep it. */
export function narrowHidden(narrow: NarrowColumns | undefined, columnId: string) {
  return narrow && !narrow.keep.includes(columnId) ? "max-md:hidden" : undefined;
}

export function isTypingTarget(target: EventTarget | null) {
  return Boolean((target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable=true], [role=dialog], [role=menu]"));
}

/**
 * A dense, sortable list grouped into sections (e.g. In use / Unused), with
 * j/k to move and Enter to open. Rows are 40px; colour only for meaning.
 * Mount it once the data is there (a SkeletonRows before): the rows stagger in
 * on that first render only.
 */
export function ResourceTable<T extends RowData>({
  label,
  columns,
  data,
  grid,
  getRowId,
  groupOf,
  groups,
  onOpen,
  initialSorting,
  empty,
  narrow,
}: {
  label: string;
  columns: ColumnDef<ResourceFeatures, T, any>[];
  data: T[];
  /** Tailwind grid-cols-[...] template, in column order. */
  grid: string;
  getRowId: (row: T) => string;
  /** Section of a row; sections render in `groups` order with their counts. */
  groupOf: (row: T) => string;
  groups: readonly string[];
  onOpen: (row: T) => void;
  initialSorting: SortingState;
  /** Shown when there are no rows: an EmptyState (what the list is, and the one action that fills it). */
  empty: React.ReactNode;
  /** The phone columns (below md); without it, every column shows and the list scrolls sideways in its box. */
  narrow?: NarrowColumns;
}) {
  const [sorting, setSorting] = useState<SortingState>(initialSorting);
  const [cursor, setCursor] = useState(0);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const stagger = useRowStagger();
  const table = useTable({ features: resourceFeatures, columns, data, getRowId, state: { sorting }, onSortingChange: setSorting });
  const sorted = table.getRowModel().rows;

  const sections = useMemo(
    () =>
      groups
        .map((name) => ({ name, rows: sorted.filter((r) => groupOf(r.original) === name) }))
        .filter((s) => s.rows.length > 0),
    [groups, sorted, groupOf],
  );
  const flat = useMemo(() => sections.flatMap((s) => s.rows), [sections]);
  const active = Math.min(cursor, Math.max(flat.length - 1, 0));

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;
      if (event.key === "j" || event.key === "ArrowDown") {
        event.preventDefault();
        setCursor((c) => Math.min(c + 1, flat.length - 1));
      } else if (event.key === "k" || event.key === "ArrowUp") {
        event.preventDefault();
        setCursor((c) => Math.max(c - 1, 0));
      } else if (event.key === "Enter" && flat[active]) {
        event.preventDefault();
        onOpen(flat[active].original);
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
    <div className="flex-1 overflow-auto" role="grid" aria-label={label} aria-rowcount={flat.length}>
      {/* As wide as the columns need: on a narrow screen the list scrolls sideways in its box, not the page. */}
      <div className="min-w-fit">
      <div role="row" className={cn("sticky top-0 z-10 grid h-8 touch:h-11 items-center gap-3 border-b border-border material-bar px-4 text-xs text-muted-foreground", grid, narrow?.grid)}>
        {table.getHeaderGroups()[0]?.headers.map((header) => {
          const sortable = header.column.getCanSort();
          const dir = header.column.getIsSorted();
          return (
            <div key={header.id} role="columnheader" className={narrowHidden(narrow, header.column.id)} aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : undefined}>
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
        <div key={section.name} role="rowgroup">
          <div className="flex h-8 items-center gap-2 bg-group-header px-4 text-xs font-medium text-muted-foreground">
            {section.name}
            <span className="tabular-nums">{section.rows.length}</span>
          </div>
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
                onClick={() => onOpen(row.original)}
                onMouseMove={() => i !== active && setCursor(i)}
                className={cn(
                  "grid h-10 touch:h-11 cursor-pointer items-center gap-3 border-b border-row-divider px-4 text-sm",
                  grid,
                  narrow?.grid,
                  enter.className,
                  i === active ? "bg-primary-subtle" : "hover:bg-group-header/60",
                )}
              >
                {row.getAllCells().map((cell) => (
                  <div key={cell.id} role="gridcell" className={cn("flex min-w-0 items-center", narrowHidden(narrow, cell.column.id))}>
                    <table.FlexRender cell={cell} />
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      ))}
      </div>
      {flat.length === 0 && empty}
    </div>
  );
}
