"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { authClient } from "@/lib/auth-client";
import { useMe } from "@/lib/permissions";
import { dropGuards } from "@/lib/unsaved";

/**
 * Keeps the session alive while the tab is used (Better Auth refetches on
 * focus, which slides the session cookie forward) and sends the user to the
 * login page as soon as their session is revoked or expires. If the browser
 * now holds another user's session (signed in elsewhere in this browser), the
 * page is reloaded from the login page so nothing of this user's stays.
 */
export function SessionWatch() {
  const router = useRouter();
  // The user this page was loaded for. A refresh can re-render the layout for
  // whoever the cookie now names; that's never carried on in place.
  const me = useMe().user.id;
  const owner = useRef(me);
  const { data, isPending, error } = authClient.useSession();

  useEffect(() => {
    if (me !== owner.current || (!isPending && !error && data && data.user.id !== owner.current)) {
      dropGuards();
      window.location.replace("/login");
    } else if (!isPending && !error && data === null) {
      router.replace("/login");
      router.refresh();
    }
  }, [data, isPending, error, router, me]);

  return null;
}
