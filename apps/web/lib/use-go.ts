"use client";

import { useRouter } from "next/navigation";
import { useCallback } from "react";
import { connection, holdPage } from "./connection";
import { leaveSafely } from "./unsaved";

/**
 * Open a page from code (⌘K, a menu, a row): what a link does. An editor with
 * unsaved changes asks first, and during an outage the page waits for Rampart
 * to be back (the server couldn't render it).
 */
export function useGo(): (href: string) => void {
  const router = useRouter();
  return useCallback(
    (href: string) =>
      leaveSafely(() => {
        if (connection.get() === "reconnecting") holdPage(href);
        else router.push(href);
      }),
    [router],
  );
}
