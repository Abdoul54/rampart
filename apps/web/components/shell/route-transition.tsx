"use client";

import { easeOut } from "@rampart/ui/lib/motion";
import { useAnimate, useReducedMotion } from "motion/react";
import { usePathname } from "next/navigation";
import { useLayoutEffect, useRef } from "react";

/**
 * The new page settles in when the path changes (not on filters or tabs, which
 * only change the query): a quick fade and a 6px rise, so the eye registers
 * that the page changed without waiting on it.
 *
 * Imperative on purpose: keying a wrapper by path would remount every client
 * component under it, and a (dashboard) template only remounts between
 * top-level sections. The first load doesn't animate, so server-rendered HTML
 * is visible before hydration.
 */
export function RouteTransition({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [scope, animate] = useAnimate<HTMLDivElement>();
  const reduce = useReducedMotion();
  const first = useRef(true);

  // Layout effect: the new page is hidden before its first paint, never flashed.
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    // Reduced motion: the fade stays, the movement goes.
    const controls = animate(
      scope.current,
      reduce ? { opacity: [0, 1] } : { opacity: [0, 1], transform: ["translateY(6px)", "none"] },
      { duration: 0.18, ease: easeOut },
    );
    return () => controls.stop();
  }, [pathname, animate, scope, reduce]);

  return (
    <div ref={scope} className="flex min-h-0 flex-1 flex-col">
      {children}
    </div>
  );
}
