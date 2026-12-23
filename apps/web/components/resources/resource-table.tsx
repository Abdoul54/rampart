"use client";

import { RowCheckbox } from "@rampart/ui/components/row-checkbox";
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
import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Selection } from "@/lib/selection";
import { useGo } from "@/lib/use-go";
import { isNarrow } from "@/lib/use-narrow";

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
  return Boolean(
    (target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable=true], [role=dialog], [role=menu], [role=listbox]"),
  );
}

/** Enter there belongs to the control that has the focus. */
export const isControl = (target: EventTarget | null) => Boolean((target as HTMLElement | null)?.closest("button, a[href]"));

/**
 * The j/k cursor, drawn as a neutral outline: violet means selected. It's the
 * row with the focus once a key has moved it. Hidden while the mouse leads, and
 * on a touch screen until a keyboard is used.
 */
export const CURSOR_ROW = "outline -outline-offset-1 outline-muted-foreground/70 pointer-coarse:not-focus-visible:outline-none";

const RowContext = createContext<{ href: string | null; focusable: boolean }>({ href: null, focusable: false });

/** What a row's cells know of it: where it leads, and whether Tab stops in it. */
export function RowScope({ href, focusable, children }: { href: string | null; focusable: boolean; children: React.ReactNode }) {
  const value = useMemo(() => ({ href, focusable }), [href, focusable]);
  return <RowContext value={value}>{children}</RowContext>;
}

/**
 * The name in a row, as the link it is: Tab reaches it from its row, a screen
 * reader lists it, Ctrl+click and the middle button open a tab. A plain click
 * is the row's own (it opens, or picks in a phone's select mode).
 */
export function RowLink({ className, children }: { className?: string; children: React.ReactNode }) {
  const { href, focusable } = useContext(RowContext);
  if (href === null) return <span className={cn("truncate", className)}>{children}</span>;
  return (
    <Link
      href={href}
      prefetch={false}
      tabIndex={focusable ? 0 : -1}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey) event.stopPropagation();
        else event.preventDefault();
      }}
      className={cn(
        "truncate rounded-sm underline-offset-4 outline-none hover:underline hover:decoration-primary focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      {children}
    </Link>
  );
}

/** A row's checkbox: the callback is per row, so only the rows that change render again. */
function PickCell({ id, name, checked, focusable, onPick }: { id: string; name: string; checked: boolean; focusable: boolean; onPick: (id: string, range: boolean) => void }) {
  const toggle = useCallback((range: boolean) => onPick(id, range), [onPick, id]);
  return <RowCheckbox checked={checked} label={`Select ${name}`} onToggle={toggle} tabIndex={focusable ? 0 : -1} />;
}

/**
 * A dense, sortable list grouped into sections (e.g. In use / Unused), with
 * j/k to move the focus and Enter to open. Rows are 40px; colour only for meaning.
 * Mount it once the data is there (a SkeletonRows before): the rows stagger in
 * on that first render only.
 *
 * With `selection`, rows can be picked: a checkbox column (on phones only in
 * the select mode), Shift for a range, x for the row under the cursor, ⌘A for
 * every row shown, Escape to let go. `bar` floats over the bottom of the list:
 * B goes to its actions, Escape comes back to the rows.
 */
export function ResourceTable<T extends RowData>({
  label,
  columns,
  data,
  grid,
  getRowId,
  groupOf,
  groups,
  hrefOf,
  onOpen,
  initialSorting,
  empty,
  narrow,
  resetKey,
  selection,
  nameOf,
  bar,
}: {
  label: string;
  columns: ColumnDef<ResourceFeatures, T, any>[];
  data: T[];
  /** Tailwind grid-cols-[...] template, in column order. */
  grid: string;
  getRowId: (row: T) => string;
  /** Section of a row; sections render in `groups` order with their counts. A section named "" has no header. */
  groupOf: (row: T) => string;
  groups: readonly string[];
  /** Where a row leads: its name (a RowLink) links there. */
  hrefOf: (row: T) => string;
  /** When opening a row isn't going to its page (a side panel). */
  onOpen?: (row: T) => void;
  initialSorting: SortingState;
  /** Shown when there are no rows: an EmptyState (what the list is, and the one action that fills it). */
  empty: React.ReactNode;
  /** The phone columns (below md); without it, every column shows and the list scrolls sideways in its box. */
  narrow?: NarrowColumns;
  /** The cursor goes back to the first row when this changes (e.g. the search). */
  resetKey?: string;
  /** Leave out when the user can't do anything with a selection. */
  selection?: Selection | undefined;
  /** What a row's checkbox is for, read aloud ("Select web-1"). */
  nameOf?: (row: T) => string;
  bar?: React.ReactNode;
}) {
  const go = useGo();
  const open = (row: T) => (onOpen ? onOpen(row) : go(hrefOf(row)));
  const [sorting, setSorting] = useState<SortingState>(initialSorting);
  const [cursor, setCursor] = useState({ index: 0, mouse: false });
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const boxRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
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
  const order = useMemo(() => flat.map((r) => r.id), [flat]);
  const active = Math.min(cursor.index, Math.max(flat.length - 1, 0));

  const [resetBy, setResetBy] = useState(resetKey);
  if (resetBy !== resetKey) {
    setResetBy(resetKey);
    setCursor({ index: 0, mouse: false });
  }

  // A row that isn't shown any more (a filter, or it's gone) isn't selected either.
  const keep = selection?.retain;
  useEffect(() => keep?.(order), [keep, order]);

  // Stable for the rows' checkboxes: what is on screen is read when one is clicked.
  const latest = useRef({ order, selection });
  latest.current = { order, selection };
  const onPick = useCallback((id: string, range: boolean) => {
    const { order, selection } = latest.current;
    selection?.pick(id, order, { range });
    // The keyboard goes on from the row just clicked.
    setCursor({ index: Math.max(order.indexOf(id), 0), mouse: true });
  }, []);
  const onPickAll = useCallback(() => latest.current.selection?.pickAll(latest.current.order), []);

  // Sorted or refetched, the row with the focus may be elsewhere: the cursor goes with it.
  useLayoutEffect(() => {
    const row = document.activeElement?.closest<HTMLDivElement>("[role=row]");
    const index = row ? rowRefs.current.indexOf(row) : -1;
    if (index >= 0) setCursor((c) => (c.mouse || c.index === index ? c : { ...c, index }));
  }, [order]);

  /** The keyboard's move: the focus goes to the row itself, so a screen reader reads it and Enter means it. */
  const moveTo = (index: number) => {
    setCursor({ index, mouse: false });
    rowRefs.current[index]?.focus({ preventScroll: true });
  };
  const picked = selection ? flat.reduce((n, r) => n + (selection.ids.has(r.id) ? 1 : 0), 0) : 0;

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || isTypingTarget(event.target)) return;
      if (selection && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "a") {
        event.preventDefault();
        selection.pickAll(order, { keyboard: true, only: "select" });
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const bar = boxRef.current?.querySelector("[role=toolbar]");
      if (event.key === "j" || event.key === "ArrowDown") {
        event.preventDefault();
        if (flat.length > 0) moveTo(Math.min(active + 1, flat.length - 1));
      } else if (event.key === "k" || event.key === "ArrowUp") {
        event.preventDefault();
        if (flat.length > 0) moveTo(Math.max(active - 1, 0));
      } else if (event.key === "Enter" && flat[active] && !isControl(event.target)) {
        event.preventDefault();
        open(flat[active].original);
      } else if (selection && event.key.toLowerCase() === "x" && flat[active]) {
        event.preventDefault();
        moveTo(active);
        selection.pick(flat[active].id, order, { range: event.shiftKey, keyboard: true });
      } else if (event.key === "b" && picked > 0 && bar) {
        event.preventDefault();
        // The first action that can be used; when none can, the way out.
        (bar.querySelector<HTMLElement>("[data-bulk-actions] button:enabled") ?? bar.querySelector<HTMLElement>("[data-bulk-clear]"))?.focus();
      } else if (selection?.selecting && event.key === "Escape") {
        event.preventDefault();
        // From the bar, back to the rows with the selection kept; from the rows, let go of it.
        const inBar = bar?.contains(document.activeElement) ?? false;
        if (inBar) moveTo(active);
        if (!inBar || picked === 0) selection.clear();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  useEffect(() => {
    rowRefs.current[active]?.scrollIntoView({ block: "nearest" });
  }, [active]);

  // The checkbox sits in the row's left padding, out of the columns' grid.
  const pad = !selection ? "" : selection.selecting ? "pl-10 touch:pl-11" : "md:pl-10 md:pointer-coarse:pl-11";
  // Over the row's bottom border too: the target is the row's full height (44px on touch).
  const pickCell = cn("absolute top-0 -bottom-px left-0 w-10 touch:w-11", selection && !selection.selecting && "max-md:hidden");

  let index = -1;
  return (
    // Focusable from code: where the focus goes when the bar it was in is gone.
    <div ref={boxRef} tabIndex={-1} className="relative flex min-h-0 flex-1 flex-col outline-none">
      <div
        ref={gridRef}
        className={cn("flex-1 overflow-auto outline-none", bar && selection?.selecting && "scroll-pb-16 pb-16 max-md:scroll-pb-32 max-md:pb-32")}
        role="grid"
        tabIndex={-1}
        aria-label={label}
        aria-rowcount={flat.length}
        aria-multiselectable={selection ? true : undefined}
      >
        {/* As wide as the columns need: on a narrow screen the list scrolls sideways in its box, not the page. */}
        <div className="min-w-fit">
          <div
            role="row"
            className={cn("sticky top-0 z-10 grid h-8 touch:h-11 items-center gap-3 border-b border-border material-bar px-4 text-xs text-muted-foreground", grid, narrow?.grid, pad)}
          >
            {selection && (
              <div role="columnheader" className={pickCell}>
                <RowCheckbox checked={picked === 0 ? false : picked === flat.length ? true : "some"} label="Select all" onToggle={onPickAll} />
              </div>
            )}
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
              {section.name !== "" && (
                <div className="flex h-8 items-center gap-2 bg-group-header px-4 text-xs font-medium text-muted-foreground">
                  {section.name}
                  <span className="tabular-nums">{section.rows.length}</span>
                </div>
              )}
              {section.rows.map((row) => {
                index += 1;
                const i = index;
                const enter = stagger(i);
                const selected = selection?.ids.has(row.id) ?? false;
                return (
                  <div
                    key={row.id}
                    style={enter.style}
                    ref={(el) => {
                      rowRefs.current[i] = el;
                    }}
                    role="row"
                    aria-selected={selection ? selected : undefined}
                    data-cursor={i === active ? "" : undefined}
                    tabIndex={i === active ? 0 : -1}
                    onFocus={(e) => {
                      const mouse = !e.target.matches(":focus-visible");
                      if (i !== active || cursor.mouse !== mouse) setCursor({ index: i, mouse });
                    }}
                    onMouseDown={(e) => selection && e.shiftKey && e.preventDefault()}
                    onClick={(e) => {
                      // Shift extends the selection from anywhere on the row; in a phone's select mode a tap picks it.
                      if (selection && (e.shiftKey || (selection.selecting && isNarrow()))) onPick(row.id, e.shiftKey);
                      else open(row.original);
                    }}
                    onMouseMove={() => {
                      if (i === active && cursor.mouse) return;
                      // The mouse leads now: Enter means the row under it, not the one the keyboard left.
                      if (i !== active && document.activeElement === rowRefs.current[active]) gridRef.current?.focus({ preventScroll: true });
                      setCursor({ index: i, mouse: true });
                    }}
                    className={cn(
                      "relative grid h-10 touch:h-11 cursor-pointer items-center gap-3 border-b border-row-divider px-4 text-sm",
                      grid,
                      narrow?.grid,
                      pad,
                      enter.className,
                      selected ? "bg-primary-subtle" : "hover:bg-group-header/60",
                      i === active && !cursor.mouse ? CURSOR_ROW : "outline-none",
                    )}
                  >
                    <RowScope href={hrefOf(row.original)} focusable={i === active}>
                    {selection && (
                      <div role="gridcell" className={pickCell}>
                        <PickCell id={row.id} name={nameOf?.(row.original) ?? row.id} checked={selected} focusable={i === active} onPick={onPick} />
                      </div>
                    )}
                    {row.getAllCells().map((cell) => (
                      <div key={cell.id} role="gridcell" data-column={cell.column.id} className={cn("flex min-w-0 items-center", narrowHidden(narrow, cell.column.id))}>
                        <table.FlexRender cell={cell} />
                      </div>
                    ))}
                    </RowScope>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        {flat.length === 0 && empty}
      </div>
      {bar}
    </div>
  );
}
