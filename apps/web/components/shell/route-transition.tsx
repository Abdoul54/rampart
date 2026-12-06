"use client";

import { easeOut } from "@rampart/ui/lib/motion";
import { useAnimate, useReducedMotion } from "motion/react";
import { usePathname } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { NAVIGATION_START, type NavigationStart, routeLoading } from "@/lib/route-labels";
import { RouteLoading } from "./route-loading";

/** A navigation quicker than this shows nothing in between (no flash). */
const SHOW_LOADING_AFTER_MS = 150;
/** A navigation that never lands (an error, a cancelled request) stops looking busy. */
const GIVE_UP_AFTER_MS = 20_000;

/**
 * The content area across page changes.
 *
 * While a navigation is on its way (any kind: links, router.push, back and
 * forward; see instrumentation-client.ts), the old page gives way to the new
 * one's title and a skeleton that says what's loading, once it takes longer
 * than 150ms. Not loading.tsx: a Suspense boundary there would let the
 * sidebar's queries fill the cache before the streamed page hydrates, and the
 * page would no longer match its server HTML.
 *
 * When the path changes (not filters or tabs, which only change the query),
 * the new page settles in: a quick fade and a 6px rise, so the eye registers
 * that the page changed without waiting on it. Imperative on purpose: keying
 * a wrapper by path would remount every client component under it. The first
 * load doesn't animate, so server-rendered HTML is visible before hydration.
 */
export function RouteTransition({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [scope, animate] = useAnimate<HTMLDivElement>();
  const reduce = useReducedMotion();
  const first = useRef(true);
  const [loading, setLoading] = useState<NavigationStart | null>(null);
  const timers = useRef<{ show?: ReturnType<typeof setTimeout>; giveUp?: ReturnType<typeof setTimeout> }>({});

  // Navigation started: after a beat, show where it's going.
  useEffect(() => {
    const t = timers.current;
    const onStart = (event: Event) => {
      const target = (event as CustomEvent<NavigationStart>).detail;
      clearTimeout(t.show);
      clearTimeout(t.giveUp);
      t.show = setTimeout(() => setLoading(target), SHOW_LOADING_AFTER_MS);
      t.giveUp = setTimeout(() => setLoading(null), GIVE_UP_AFTER_MS);
    };
    window.addEventListener(NAVIGATION_START, onStart);
    return () => {
      window.removeEventListener(NAVIGATION_START, onStart);
      clearTimeout(t.show);
      clearTimeout(t.giveUp);
    };
  }, []);

  // Arrived: the page is the truth again. A "show" that fires late (between
  // the commit and the effect below) can't stick: it only counts on the page it started from.
  const [lastPath, setLastPath] = useState(pathname);
  if (pathname !== lastPath) {
    setLastPath(pathname);
    setLoading(null);
  }
  useEffect(() => {
    clearTimeout(timers.current.show);
    clearTimeout(timers.current.giveUp);
  }, [pathname]);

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

  const pending = loading && loading.from === pathname ? routeLoading(loading.to) : null;
  return (
    <div ref={scope} className="flex min-h-0 flex-1 flex-col">
      {pending && <RouteLoading title={pending.title} label={pending.label} />}
      {/* Kept mounted (state survives a cancelled navigation), just not shown. */}
      <div hidden={pending !== null} className="flex min-h-0 flex-1 flex-col">
        {children}
      </div>
    </div>
  );
}
