import type { ScoreTrend } from "@bulkhead/shared";
import { cn } from "@bulkhead/ui/lib/utils";
import {
  ArrowDownRightIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
} from "lucide-react";
import { formatDay } from "@/lib/dashboard";

/** Score change vs 7 days ago: an arrow *and* a signed number, never colour alone. */
export function TrendArrow({
  trend,
  className,
}: {
  trend: ScoreTrend | null;
  className?: string;
}) {
  if (!trend)
    return (
      <span className={cn("text-xs text-muted-foreground", className)}>—</span>
    );
  const { delta } = trend;
  const Icon =
    delta > 0
      ? ArrowUpRightIcon
      : delta < 0
        ? ArrowDownRightIcon
        : ArrowRightIcon;
  const words =
    delta > 0 ? `Up ${delta}` : delta < 0 ? `Down ${-delta}` : "No change";
  const label = `${words} since ${formatDay(trend.since)} (was ${trend.previous})`;
  return (
    <span
      title={label}
      aria-label={label}
      className={cn(
        "inline-flex items-center gap-0.5 font-mono text-xs tabular-nums",
        delta < 0
          ? "text-severity-high"
          : delta > 0
            ? "text-foreground"
            : "text-muted-foreground",
        className,
      )}
    >
      <Icon aria-hidden="true" className="size-3.5" />
      {delta > 0 ? `+${delta}` : delta}
    </span>
  );
}
