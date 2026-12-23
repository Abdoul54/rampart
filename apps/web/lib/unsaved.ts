"use client";

/*
 * Unsaved work in an editor. While one has changes, every way off its page
 * asks first: a link, the browser's Back and Forward, a reload or a closed
 * tab, and code that navigates (⌘K, menus) through `leaveSafely`. The editor
 * asks (components/unsaved-guard.tsx); this file only catches the leaving.
 * Nothing typed is ever kept in the browser's storage: it may hold secrets.
 */

type Ask = (proceed: () => void) => void;

/** Editors with unsaved changes, the innermost last. */
const guards: Ask[] = [];
/** The page the guards protect: a new query or hash on it isn't leaving. */
let path = "";
/** Follows a link once it's agreed; the app's router, set by the editor. */
let navigate: (href: string) => void = (href) => window.location.assign(href);
/** The way back to the editor is on its way (see onPop). */
let returning: (() => void) | null = null;
/** Where the history was before the last move, when the browser says so. */
let previousIndex: number | null = null;

/** Go somewhere from code: at once, or after the editor on the page has asked. */
export function leaveSafely(proceed: () => void): void {
  const ask = guards.at(-1);
  if (ask) ask(proceed);
  else proceed();
}

/** The page must go whatever is on it (another person is signed in now): no question, not even the browser's. */
export function dropGuards(): void {
  guards.length = 0;
  listen(false);
}

/** The history entry the browser is on, where it has the Navigation API. */
interface HistoryNavigation extends EventTarget {
  currentEntry: { index: number } | null;
}
const nav = () => (window as unknown as { navigation?: HistoryNavigation }).navigation;

function onEntryChange(event: Event) {
  previousIndex = (event as unknown as { from?: { index: number } }).from?.index ?? null;
}

function onBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
}

function onClick(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = (event.target as Element | null)?.closest?.("a[href]");
  if (!(link instanceof HTMLAnchorElement) || link.target === "_blank" || link.hasAttribute("download")) return;
  const url = new URL(link.href, window.location.href);
  // Another site: the browser unloads the page, and asks itself.
  if (url.origin !== window.location.origin || url.pathname === path) return;
  event.preventDefault();
  event.stopPropagation();
  const follow = navigate;
  leaveSafely(() => follow(url.pathname + url.search + url.hash));
}

/**
 * Back or Forward: the address has already changed, the page hasn't. Return to
 * the editor's address before the router hears of the move, then ask.
 */
function onPop(event: PopStateEvent) {
  if (returning) {
    event.stopImmediatePropagation();
    const ask = returning;
    returning = null;
    ask();
    return;
  }
  if (guards.length === 0 || window.location.pathname === path) return;
  event.stopImmediatePropagation();
  const now = nav()?.currentEntry?.index;
  // Without the Navigation API there's no telling which way: Back, by far the likeliest.
  const home = now !== undefined && previousIndex !== null && previousIndex !== now ? previousIndex - now : 1;
  returning = () => leaveSafely(() => window.history.go(-home));
  window.history.go(home);
}

let listening = false;
function listen(on: boolean) {
  if (on === listening) return;
  listening = on;
  const set = on ? "addEventListener" : "removeEventListener";
  // Capture: before the links' own handlers.
  document[set]("click", onClick as EventListener, true);
  window[set]("beforeunload", onBeforeUnload as EventListener);
}

/**
 * Called once, before the app starts (instrumentation-client.ts). Listeners on
 * the window run in the order they were added, capture or not, and React shows
 * the page Back leads to between two of them: added along with the editor, after
 * the router's, this one was gone before its turn.
 */
export function watchHistory(): void {
  window.addEventListener("popstate", onPop, true);
  nav()?.addEventListener("currententrychange", onEntryChange);
}

/** An editor has unsaved changes. Returns how to say it no longer does. */
export function guard(ask: Ask, follow: (href: string) => void): () => void {
  if (guards.length === 0) {
    path = window.location.pathname;
    previousIndex = null;
  }
  guards.push(ask);
  navigate = follow;
  listen(true);
  return () => {
    const i = guards.lastIndexOf(ask);
    if (i >= 0) guards.splice(i, 1);
    if (guards.length === 0) listen(false);
  };
}
