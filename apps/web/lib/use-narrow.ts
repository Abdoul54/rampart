"use client";

import { useSyncExternalStore } from "react";

/** Below Tailwind's `md` (48rem): phones and small tablets, where the sidebar is a sheet. */
const NARROW = "(max-width: 47.98rem)";

function subscribe(onChange: () => void) {
  const mq = window.matchMedia(NARROW);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

/**
 * Whether the screen is narrow. The server renders the wide layout, whose
 * sidebar CSS hides below `md`, so a phone never sees it flash; the client
 * then moves the sidebar into the sheet.
 */
export function useNarrow() {
  return useSyncExternalStore(subscribe, () => window.matchMedia(NARROW).matches, () => false);
}

/** The same, asked once in an event handler. */
export const isNarrow = () => window.matchMedia(NARROW).matches;

const TOUCH = "(max-width: 47.98rem), (pointer: coarse)";

function subscribeTouch(onChange: () => void) {
  const mq = window.matchMedia(TOUCH);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

/** Touch-sized (globals.css, `touch:`): rows and controls are 44px. */
export function useTouchSized() {
  return useSyncExternalStore(subscribeTouch, () => window.matchMedia(TOUCH).matches, () => false);
}
