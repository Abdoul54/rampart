import { cn } from "@rampart/ui/lib/utils";
import Link from "next/link";
import { TheLine } from "./the-line";

/**
 * The bar at the top of every page. With `parent`, it reads as a breadcrumb
 * (Containers / web-1) so a detail page always says where it sits and how to
 * get back. The Line runs along its bottom edge, with the open findings'
 * counts after the title.
 */
export function PageHeader({
  title,
  parent,
  mono = false,
  marker,
  children,
}: {
  title: string;
  /** The list this page belongs to. */
  parent?: { href: string; label: string };
  /** Technical names (container, image, stack) are set in JetBrains Mono. */
  mono?: boolean;
  /** A short note after the title, e.g. "this Rampart". */
  marker?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <header className="relative flex h-11 shrink-0 items-center justify-between gap-4 border-b border-border px-4">
      <div className="flex min-w-0 items-center gap-2 text-sm">
        {parent && (
          <>
            <Link href={parent.href} className="shrink-0 rounded-sm text-muted-foreground transition-colors duration-(--duration-base) ease-out hover:text-foreground focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-primary">
              {parent.label}
            </Link>
            <span aria-hidden="true" className="text-muted-foreground">
              /
            </span>
          </>
        )}
        <h1 className={cn("truncate text-sm text-foreground", mono ? "font-mono" : "font-medium")}>{title}</h1>
        {marker && <span className="shrink-0 text-xs text-muted-foreground">· {marker}</span>}
        <TheLine />
      </div>
      {children && <div className="flex shrink-0 items-center gap-2">{children}</div>}
    </header>
  );
}
