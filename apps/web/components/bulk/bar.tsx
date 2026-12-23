"use client";

import { BULK_MAX_ITEMS } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { ListChecksIcon, XIcon } from "lucide-react";
import { useEffect } from "react";
import { type BulkResource, selectedText } from "@/lib/bulk";
import type { Selection } from "@/lib/selection";

export interface BulkAction {
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
  /** Why it's off for this user or this host ("Needs the admin role"). Said in the bar, not only in a tooltip. */
  reason?: string | null;
  destructive?: boolean;
}

/** "Remove needs the admin role"; the reason alone when it holds for every action. */
function whyOff(actions: BulkAction[]): string | null {
  const off = actions.filter((a) => a.reason);
  const first = off[0]?.reason;
  if (!first) return null;
  if (off.length === actions.length && off.every((a) => a.reason === first)) return first;
  return off.map((a) => `${a.label.replace(/…$/, "")} ${a.reason!.charAt(0).toLowerCase()}${a.reason!.slice(1)}`).join(" · ");
}

/**
 * What to do with the rows picked: floats over the bottom of the list while
 * something is selected, and through a phone's whole select mode, where it's
 * the way out too. Goes in ResourceTable's `bar`.
 */
export function BulkBar({
  of,
  selection,
  shown,
  actions,
}: {
  /** What the rows are. */
  of: BulkResource;
  selection: Selection;
  /** Ids of the rows on screen. */
  shown: readonly string[];
  actions: BulkAction[];
}) {
  const count = selection.ids.size;
  const tooMany = count > BULK_MAX_ITEMS ? `At most ${BULK_MAX_ITEMS} at a time` : null;
  const note = tooMany ?? whyOff(actions);

  // Toasts rise above the bar instead of covering its buttons (globals.css).
  const { selecting } = selection;
  useEffect(() => {
    if (!selecting) return;
    document.documentElement.dataset.bulkBar = "";
    return () => {
      delete document.documentElement.dataset.bulkBar;
    };
  }, [selecting]);

  return (
    <>
      {/* Always mounted, so a screen reader hears each change. */}
      <span role="status" className="sr-only">
        {count > 0 && (
          <>
            {selectedText(of, count, shown.length)}
            <span className="pointer-coarse:hidden"> Press B for actions.</span>
          </>
        )}
      </span>
      {selection.selecting && (
        <div
          role="toolbar"
          aria-label="Actions for the selected rows"
          data-floating
          data-motion={selection.viaKeyboard ? "none" : undefined}
          className="motion-bar glass-overlay glass-rim absolute inset-x-0 bottom-3 z-20 mx-auto flex w-fit max-w-[calc(100%-1rem)] items-center gap-x-3 gap-y-1 rounded-xl py-1.5 pr-1.5 pl-4 shadow-popover max-md:bottom-[max(0.5rem,env(safe-area-inset-bottom))] max-md:w-[calc(100%-1rem)] max-md:flex-wrap max-md:px-2"
        >
          <span className="shrink-0 text-sm text-foreground max-md:flex-1 max-md:pl-2">
            <span className="font-medium tabular-nums">{count}</span> selected
          </span>
          {/* Phones: the bar is the select mode, so choosing everything and leaving are in it. */}
          <Button variant="ghost" size="sm" className="md:hidden" onClick={() => selection.pickAll(shown)}>
            {count > 0 && count === shown.length ? "Select none" : "Select all"}
          </Button>
          <Button variant="ghost" size="sm" className="md:hidden" onClick={selection.clear}>
            Done
          </Button>
          {note && <span className="min-w-0 text-xs text-muted-foreground max-md:order-last max-md:w-full max-md:px-2 max-md:pb-1">{note}</span>}
          <div data-bulk-actions className="flex items-center gap-1.5 max-md:w-full max-md:[&>*]:flex-1">
            {actions.map((a) => (
              <Button
                key={a.label}
                variant={a.destructive ? "destructive" : "secondary"}
                size="sm"
                disabled={count === 0 || Boolean(a.reason ?? tooMany)}
                title={a.reason ?? undefined}
                onClick={a.onClick}
              >
                {a.icon}
                {a.label}
              </Button>
            ))}
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Clear the selection"
            title="Clear"
            data-bulk-clear
            className="max-md:hidden"
            onClick={(e) => {
              // The bar goes with the selection: hand the focus to the list.
              e.currentTarget.closest("[role=toolbar]")?.parentElement?.querySelector<HTMLElement>("[role=row][data-cursor]")?.focus({ preventScroll: true });
              selection.clear();
            }}
          >
            <XIcon />
          </Button>
        </div>
      )}
    </>
  );
}

/** Phones: turns on the select mode (elsewhere the checkboxes are always there). */
export function SelectButton({ selection, className }: { selection: Selection; className?: string }) {
  return (
    <Button
      variant="outline"
      size="sm"
      aria-pressed={selection.selecting}
      className={`md:hidden ${className ?? ""}`}
      onClick={selection.selecting ? selection.clear : selection.begin}
    >
      <ListChecksIcon data-icon="inline-start" />
      Select
    </Button>
  );
}

/** The list's shortcuts, beside its filters. */
export function ListKeys({ selectable, className }: { selectable: boolean; className?: string }) {
  return (
    <span className={`max-md:hidden pointer-coarse:hidden text-xs text-muted-foreground ${className ?? ""}`}>
      <kbd className="font-mono">j</kbd>/<kbd className="font-mono">k</kbd> to move, <kbd className="font-mono">↵</kbd> to open
      {selectable && (
        <>
          , <kbd className="font-mono">x</kbd> to select, <kbd className="font-mono">b</kbd> for actions
        </>
      )}
    </span>
  );
}
