import { Skeleton } from "@rampart/ui/components/skeleton";
import { cn } from "@rampart/ui/lib/utils";

/* Shaped placeholders for the parts of details, sheets and dialogs that load on
   their own. Each says what is loading to screen readers (role=status), and,
   like every Skeleton, stays invisible for the first 150ms. */

const WIDTHS = [64, 42, 78, 50, 70, 36];

/** One line of text still loading, e.g. a scan summary in a detail page. */
export function InlineSkeleton({ label, className }: { label: string; className?: string }) {
  return (
    <span role="status" className={cn("inline-flex min-w-0 items-center", className)}>
      <span className="sr-only">{label}</span>
      <Skeleton className="h-3 w-40 max-w-full" />
    </span>
  );
}

/**
 * Rows of a short list (findings in a dialog, items to prune), in the list's
 * own grid so the real rows land where the bars were.
 */
export function ListSkeleton({
  label,
  rows = 3,
  columns = 2,
  grid,
  className,
}: {
  label: string;
  rows?: number;
  columns?: number;
  /** The list's grid-cols-[...] template; without it, one bar per row. */
  grid?: string;
  className?: string;
}) {
  return (
    <div role="status" className={cn("flex flex-col", className)}>
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, r) => (
        <div key={r} className={cn("items-center gap-3 px-3 py-2", grid ? cn("grid", grid) : "flex")}>
          {Array.from({ length: grid ? columns : 1 }, (_, c) => (
            <div key={c} className="min-w-0">
              <Skeleton style={{ width: `${WIDTHS[(r * 2 + c) % WIDTHS.length]}%` }} />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** A side sheet's body while its subject loads: a title, a line of facts, then a few sections. */
export function SheetSkeleton({ label }: { label: string }) {
  return (
    <div role="status" className="flex flex-col">
      <span className="sr-only">{label}</span>
      <div className="flex flex-col gap-2 border-b border-border px-4 py-3">
        <Skeleton className="h-4 w-3/5" />
        <Skeleton className="w-2/5" />
      </div>
      {[0, 1, 2].map((s) => (
        <div key={s} className="flex flex-col gap-2 border-b border-border px-4 py-4">
          <Skeleton className="w-24" />
          <Skeleton style={{ width: `${WIDTHS[s % WIDTHS.length]}%` }} />
          <Skeleton style={{ width: `${WIDTHS[(s + 2) % WIDTHS.length]}%` }} />
        </div>
      ))}
    </div>
  );
}
