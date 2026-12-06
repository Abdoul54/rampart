import { cn } from "cn"

/**
 * A summary number whose digits roll to the new value (CLAUDE.md, "Motion"):
 * the score, the summary strip, The Line. Never in table cells or rows that
 * refresh.
 *
 * Each digit is a column of 0–9 drawn by CSS (motion.css, `.rolling-digit`),
 * moved with `transform` only. The columns are generated content, so the page's
 * text (screen readers, copy, `innerText`) is just the number, once. The first
 * render shows the value in place; only later changes roll. A formatted value
 * ("1.2 GB") rolls its digits and keeps the rest in place.
 */
function RollingNumber({ value, className }: { value: number | string; className?: string }) {
  const text = String(value)
  const chars = [...text]
  return (
    <span className={cn("inline-flex tabular-nums", className)}>
      <span className="sr-only">{text}</span>
      <span aria-hidden="true" className="inline-flex">
        {chars.map((ch, i) => {
          // Keyed from the right, so the units stay the units when the number grows a digit.
          const key = chars.length - i
          return /\d/.test(ch) ? (
            <span key={key} className="rolling-digit">
              <span className="rolling-digit-column" style={{ transform: `translateY(${-Number(ch) * 10}%)` }} />
            </span>
          ) : (
            <span key={key} className="rolling-digit-static" data-char={ch} />
          )
        })}
      </span>
    </span>
  )
}

export { RollingNumber }
