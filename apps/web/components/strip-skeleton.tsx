import { Skeleton } from "@rampart/ui/components/skeleton";

/** The summary strip's shape while it loads: a few numbers with their labels. */
export function StripSkeleton({ label }: { label: string }) {
  return (
    <span role="status" className="flex items-center gap-5">
      <span className="sr-only">{label}</span>
      {[72, 96, 64, 64].map((w, i) => (
        <Skeleton key={i} style={{ width: w }} />
      ))}
    </span>
  );
}
