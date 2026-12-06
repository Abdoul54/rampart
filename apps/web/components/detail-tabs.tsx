"use client";

import { TabsList } from "@rampart/ui/components/tabs";
import { cn } from "@rampart/ui/lib/utils";
import { useEffect, useRef } from "react";

/**
 * A detail page's tab strip. It stays at the top while the page scrolls
 * (switching tab never means scrolling back up), and on a narrow screen it
 * scrolls sideways on its own instead of running off the edge, keeping the
 * selected tab in view (a deep link to the last tab included).
 */
export function DetailTabsList({ value, className, children }: { value: string; className?: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = ref.current;
    const tab = list?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!list || !tab) return;
    // Only sideways, and only within the strip: never moves the page.
    if (tab.offsetLeft < list.scrollLeft) list.scrollLeft = tab.offsetLeft - 16;
    else if (tab.offsetLeft + tab.offsetWidth > list.scrollLeft + list.clientWidth) list.scrollLeft = tab.offsetLeft + tab.offsetWidth - list.clientWidth + 16;
  }, [value]);
  return (
    <TabsList
      ref={ref}
      variant="line"
      className={cn(
        "sticky top-0 z-10 h-10 w-full shrink-0 justify-start gap-2 overflow-x-auto overflow-y-hidden overscroll-x-contain rounded-none border-b border-border bg-panel px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        className,
      )}
    >
      {children}
    </TabsList>
  );
}
