import { type CSSProperties, useEffect, useState } from "react"

/** Rows past this one arrive with it: a long list doesn't make the user wait. */
const MAX_STAGGERED = 10
/** Long enough for the last staggered row to finish (motion.css, `.row-enter`). */
const SETTLE_MS = MAX_STAGGERED * 30 + 240

/**
 * Rows of a list enter one after another, 30ms apart, the first time the list
 * shows its data, and never again: a refetch, a sort, a filter or a row added
 * later just appears. Pass `ready` as false while the list still shows a
 * skeleton, so the stagger waits for the real rows.
 *
 * Returns the props for row `index`: spread them on the row (the class carries
 * the animation, the variable its delay).
 */
export function useRowStagger(ready = true) {
  const [entering, setEntering] = useState(true)

  useEffect(() => {
    if (!ready || !entering) return
    const t = setTimeout(() => setEntering(false), SETTLE_MS)
    return () => clearTimeout(t)
  }, [ready, entering])

  return (index: number): { className?: string; style?: CSSProperties } =>
    entering ? { className: "row-enter", style: { "--row": Math.min(index, MAX_STAGGERED) } as CSSProperties } : {}
}
