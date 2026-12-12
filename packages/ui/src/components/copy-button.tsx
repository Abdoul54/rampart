"use client"

import * as React from "react"
import { CheckIcon, CopyIcon } from "lucide-react"

import { Button } from "@rampart/ui/components/button"
import { toast } from "@rampart/ui/components/toast"

/** How long "Copied" stays before the button reads "Copy" again. */
const COPIED_MS = 1_600

/**
 * Copies `text` and says so in place: the icon turns into a check and the
 * label into "Copied" (motion.css, `.swap`). Both states share one grid cell,
 * so the button never changes width. Screen readers hear "Copied" once.
 *
 * The clipboard only exists on secure pages (HTTPS, localhost); elsewhere it
 * says so instead of failing silently.
 *
 * `label` omitted: an icon button (give it `aria-label`).
 */
function CopyButton({
  text,
  label,
  copiedLabel = "Copied",
  variant = "ghost",
  size,
  className,
  ...props
}: Omit<React.ComponentProps<typeof Button>, "onClick" | "children"> & {
  /** What is copied, or a function that returns it when clicked. */
  text: string | (() => string)
  /** Visible label ("Copy", "Copy codes"). */
  label?: string
  copiedLabel?: string
}) {
  const [copied, setCopied] = React.useState(false)
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined)
  React.useEffect(() => () => clearTimeout(timer.current), [])

  async function copy() {
    try {
      if (!navigator.clipboard) throw new Error("no clipboard")
      await navigator.clipboard.writeText(
        typeof text === "function" ? text() : text,
      )
    } catch {
      toast.add({
        type: "error",
        title: "Couldn't copy",
        description:
          "The browser only allows copying on HTTPS pages. Select the text and copy it by hand.",
      })
      return
    }
    setCopied(true)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setCopied(false), COPIED_MS)
  }

  // The name stays "Copy …" in both states; the change is announced in the status after it.
  return (
    <>
      <Button
        type="button"
        variant={variant}
        size={size ?? (label ? "default" : "icon-sm")}
        className={className}
        onClick={() => void copy()}
        {...props}
        aria-label={props["aria-label"] ?? label}
      >
        <span
          data-icon={label ? "inline-start" : undefined}
          aria-hidden="true"
          className="swap swap-icon"
        >
          <CopyIcon {...(copied ? { "data-off": "" } : {})} />
          <CheckIcon {...(copied ? {} : { "data-off": "" })} />
        </span>
        {label && (
          <span aria-hidden="true" className="swap">
            <span {...(copied ? { "data-off": "" } : {})}>{label}</span>
            <span {...(copied ? {} : { "data-off": "" })}>{copiedLabel}</span>
          </span>
        )}
      </Button>
      <span role="status" className="sr-only">
        {copied ? copiedLabel : ""}
      </span>
    </>
  )
}

export { CopyButton }
