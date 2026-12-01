"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { authClient } from "@/lib/auth-client";

/**
 * Keeps the session alive while the tab is used (Better Auth refetches on
 * focus, which slides the session cookie forward) and sends the user to the
 * login page as soon as their session is revoked or expires.
 */
export function SessionWatch() {
  const router = useRouter();
  const { data, isPending, error } = authClient.useSession();

  useEffect(() => {
    if (!isPending && !error && data === null) {
      router.replace("/login");
      router.refresh();
    }
  }, [data, isPending, error, router]);

  return null;
}
