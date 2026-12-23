import * as React from "react"
import { CircleXIcon, TriangleAlertIcon } from "lucide-react"
import { cn } from "@rampart/ui/lib/utils"

type NoticeTextProps = React.HTMLAttributes<HTMLElement> & {
  /** `span` sits inside a line of text, the others are lines of their own. */
  as?: "p" | "span" | "li" | "div"
  /** One line, cut at the end (the icon stays). */
  truncate?: boolean
}

/**
 * Something failed, or needs a look: always an icon and words, in the error or
 * warning colour. The severity colours are for findings and CVEs only
 * (CLAUDE.md, "UI design"), so a failure never reads as a critical finding.
 */
function noticeText(tone: "error" | "warning", Icon: typeof CircleXIcon) {
  return function NoticeText({ as: Tag = "p", truncate = false, className, children, ...props }: NoticeTextProps) {
    return (
      <Tag
        data-tone={tone}
        className={cn(
          "min-w-0 items-start gap-1.5",
          Tag === "span" ? "inline-flex" : "flex",
          tone === "error" ? "text-error" : "text-warning",
          className
        )}
        {...props}
      >
        <span aria-hidden="true" className="flex h-lh shrink-0 items-center">
          <Icon className="size-3.5" />
        </span>
        <span className={cn("min-w-0", truncate && "truncate")}>{children}</span>
      </Tag>
    )
  }
}

const ErrorText = noticeText("error", CircleXIcon)
const WarningText = noticeText("warning", TriangleAlertIcon)

export { ErrorText, WarningText }
