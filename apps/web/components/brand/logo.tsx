import { cn } from "@bulkhead/ui/lib/utils";

/** Rampart mark (public/brand/rampart-mark.svg). Decorative: the wordmark or a label names it. */
export function LogoMark({ className }: { className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- static SVG; the image optimizer is off (images.unoptimized)
    <img
      src="/brand/rampart-mark.svg"
      alt=""
      width={24}
      height={20}
      draggable={false}
      className={cn("h-5 w-auto shrink-0 select-none", className)}
    />
  );
}

export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 text-foreground", className)}>
      <LogoMark />
      <span className="text-sm font-semibold tracking-tight">Rampart</span>
    </span>
  );
}
