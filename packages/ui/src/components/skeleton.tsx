import { cn } from "cn"

/**
 * The shape of something loading. Invisible for the first 150ms, so a fast
 * load never flashes a placeholder (motion.css, `.skeleton`).
 */
function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      aria-hidden="true"
      className={cn("skeleton h-3 rounded-sm", className)}
      {...props}
    />
  )
}

/* Fixed, varied bar widths (percent of the cell): reads as data, stays stable between renders. */
const WIDTHS = [72, 48, 60, 36, 84, 54, 42, 66]

/**
 * Placeholder for a list of 40px rows. Pass the list's own grid template as
 * `gridClassName` so columns line up with the real rows when they arrive.
 * Screen readers get one status message (`label`, which should say what is
 * loading), not a run of empty rows.
 */
function SkeletonRows({
  rows = 8,
  columns = 4,
  label,
  gridClassName,
  narrowColumns,
  className,
}: {
  rows?: number
  columns?: number
  /** What is loading, e.g. "Loading containers". */
  label: string
  /** The real list's `grid-cols-[...]` template. Without it, columns share the width. */
  gridClassName?: string
  /** Below md, only the first this many columns show (the list's phone columns: put their template in `gridClassName` too). */
  narrowColumns?: number
  className?: string
}) {
  return (
    <div role="status" className={cn("flex flex-col", className)}>
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, r) => (
        <div
          key={r}
          className={cn(
            "h-10 touch:h-11 items-center gap-4 border-b border-row-divider px-4",
            gridClassName ? cn("grid", gridClassName) : "flex"
          )}
        >
          {Array.from({ length: columns }, (_, c) => (
            <div key={c} className={cn("min-w-0", !gridClassName && "flex-1", narrowColumns !== undefined && c >= narrowColumns && "max-md:hidden")}>
              <Skeleton style={{ width: `${WIDTHS[(r * 3 + c) % WIDTHS.length]}%` }} />
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

export { Skeleton, SkeletonRows }
