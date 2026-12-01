import { cn } from "@bulkhead/ui/lib/utils";

/** Bulkhead mark: a hull split into watertight compartments. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" aria-hidden="true" className={cn("size-5", className)}>
      <rect x="2.75" y="2.75" width="14.5" height="14.5" rx="3" stroke="currentColor" strokeWidth="1.5" />
      <path d="M7.75 3v14M12.25 3v14" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 text-foreground", className)}>
      <LogoMark />
      <span className="text-sm font-medium tracking-tight">Bulkhead</span>
    </span>
  );
}
