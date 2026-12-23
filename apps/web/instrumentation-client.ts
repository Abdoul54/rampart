/**
 * Client instrumentation (Next loads it before the app). Used for two things:
 * hearing of Back before the router does, so an editor can ask first
 * (lib/unsaved.ts), and telling the shell a navigation to another page has started, for every
 * kind (links, router.push, back and forward), so the content area can say
 * what is loading instead of sitting still. See RouteTransition.
 */
import { NAVIGATION_START, type NavigationStart } from "@/lib/route-labels";
import { watchHistory } from "@/lib/unsaved";

watchHistory();

export function onRouterTransitionStart(url: string) {
  const target = new URL(url, window.location.href);
  // Filters and tabs only change the query: the page stays, nothing to announce.
  if (target.pathname === window.location.pathname) return;
  window.dispatchEvent(new CustomEvent<NavigationStart>(NAVIGATION_START, { detail: { to: target.pathname, from: window.location.pathname } }));
}
