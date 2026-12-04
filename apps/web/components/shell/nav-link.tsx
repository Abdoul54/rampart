"use client";

import { cn } from "@rampart/ui/lib/utils";
import Link from "next/link";
import { usePathname } from "next/navigation";

export function NavLink({
  href,
  icon,
  children,
  badge,
}: {
  href: string;
  icon: React.ReactNode;
  children: React.ReactNode;
  /** Right-aligned count (e.g. open findings). */
  badge?: React.ReactNode;
}) {
  const pathname = usePathname();
  // Env overview (/env/:id) is exact; other sections match their subtree.
  const active = /^\/env\/[^/]+$/.test(href) ? pathname === href : pathname.startsWith(href);

  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={cn(
        "group flex h-8 items-center gap-2 rounded-md px-2 text-sm text-muted-foreground outline-none",
        "transition-colors hover:bg-group-header hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
        "[&_svg]:size-4 [&_svg]:shrink-0",
        // Accent marks the active state (CLAUDE.md: accent = buttons, active, score bar).
        active && "bg-primary-subtle text-foreground [&_svg]:text-primary",
      )}
    >
      {icon}
      {children}
      {badge !== undefined && badge !== null && <span className="ml-auto text-xs text-muted-foreground tabular-nums">{badge}</span>}
    </Link>
  );
}
