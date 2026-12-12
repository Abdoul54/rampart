"use client";

import { springSnappy } from "@rampart/ui/lib/motion";
import { cn } from "@rampart/ui/lib/utils";
import { m } from "motion/react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useContext, useEffect, useState } from "react";

/**
 * The link being navigated to, set on click. The indicator moves on the click
 * instead of after the next page has loaded (response on input, not on
 * completion); the URL catches up and clears it.
 */
const PendingNav = createContext<{ pending: string | null; setPending: (href: string | null) => void }>({
  pending: null,
  setPending: () => {},
});

export function NavIndicatorScope({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [pending, setPending] = useState<string | null>(null);
  // Arrived (or went somewhere else): the URL is the truth again.
  useEffect(() => setPending(null), [pathname]);
  return <PendingNav.Provider value={{ pending, setPending }}>{children}</PendingNav.Provider>;
}

function matches(href: string, pathname: string) {
  // Env overview (/env/:id) is exact; other sections match their subtree.
  return /^\/env\/[^/]+$/.test(href) ? pathname === href : pathname.startsWith(href);
}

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
  const { pending, setPending } = useContext(PendingNav);
  const current = matches(href, pathname);
  const active = pending ? pending === href : current;

  return (
    <Link
      href={href}
      aria-current={current ? "page" : undefined}
      onClick={(e) => {
        // A new tab or window doesn't move the indicator here.
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        if (!current) setPending(href);
      }}
      className={cn(
        "group relative isolate flex h-8 items-center touch:h-11 gap-2 rounded-md px-2 text-sm text-muted-foreground outline-none",
        "transition-colors duration-(--duration-base) ease-out hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
        "[&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:transition-colors [&_svg]:duration-(--duration-base)",
        // Accent marks the active state (CLAUDE.md: accent = buttons, active, score bar).
        active && "text-foreground hover:bg-transparent [&_svg]:text-primary",
      )}
    >
      {/* One fill shared by all links: it slides to the active one (layoutId, domMax). */}
      {active && (
        <m.span
          layoutId="sidebar-active"
          aria-hidden="true"
          transition={springSnappy}
          className="absolute inset-0 -z-10 rounded-md bg-primary-subtle"
        />
      )}
      {icon}
      {children}
      {badge !== undefined && badge !== null && <span className="ml-auto text-xs text-muted-foreground tabular-nums">{badge}</span>}
    </Link>
  );
}
