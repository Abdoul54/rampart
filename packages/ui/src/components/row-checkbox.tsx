"use client"

import * as React from "react"
import { cn } from "cn"
import { CheckIcon, MinusIcon } from "lucide-react"

/**
 * The checkbox of a list row (and "some" in the header, when part of the rows
 * are picked). A plain button with the checkbox role: long lists hold hundreds,
 * and a click has to say whether Shift was down. It fills its cell, so the
 * whole cell is the target (44px on touch).
 */
const RowCheckbox = React.memo(function RowCheckbox({
  checked,
  label,
  onToggle,
  tabIndex,
  className,
}: {
  checked: boolean | "some"
  label: string
  /** `range`: Shift was held. */
  onToggle: (range: boolean) => void
  tabIndex?: number
  className?: string
}) {
  return (
    <button
      type="button"
      role="checkbox"
      data-slot="row-checkbox"
      aria-checked={checked === "some" ? "mixed" : checked}
      aria-label={label}
      tabIndex={tabIndex}
      // Shift-click picks rows: don't let the browser select the text between them.
      onMouseDown={(e) => e.shiftKey && e.preventDefault()}
      onClick={(e) => {
        e.stopPropagation()
        onToggle(e.shiftKey)
      }}
      className={cn("group/row-checkbox grid size-full cursor-pointer place-items-center outline-none", className)}
    >
      <span
        aria-hidden="true"
        className={cn(
          "grid size-4 place-content-center rounded-[4px] border bg-foreground/[0.035] group-focus-visible/row-checkbox:border-ring group-focus-visible/row-checkbox:ring-3 group-focus-visible/row-checkbox:ring-ring/50",
          checked
            ? "border-primary bg-primary text-primary-foreground"
            : "border-muted-foreground/60 group-hover/row-checkbox:border-muted-foreground"
        )}
      >
        {checked === true && <CheckIcon className="size-3.5" />}
        {checked === "some" && <MinusIcon className="size-3.5" />}
      </span>
    </button>
  )
})

export { RowCheckbox }
