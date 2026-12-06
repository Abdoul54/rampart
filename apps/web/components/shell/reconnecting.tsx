"use client";

import { WS_CLOSE } from "@rampart/shared";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { type ConnectionStatus, connection } from "@/lib/connection";
import { authClient } from "@/lib/auth-client";
import { bulkKeys } from "@/lib/bulk";
import { containerKeys } from "@/lib/containers";
import { dashboardKeys } from "@/lib/dashboard";
import { stackKeys } from "@/lib/stacks";
import { useMe } from "@/lib/permissions";
import { resourceKeys } from "@/lib/resources";
import { wsUrl } from "@/lib/ws";

// TanStack Query's idea of "online" is Rampart's, not the browser's
// online/offline events: the browser can be online while Rampart restarts.
onlineManager.setEventListener((setOnline) => connection.subscribe(() => setOnline(connection.get() === "online")));

function useConnection(): ConnectionStatus {
  return useSyncExternalStore(connection.subscribe, connection.get, () => "online");
}

/** Shown only past this: a restart that takes a blink shouldn't flash a strip. */
const GRACE_MS = 1000;
/** Reconnect attempts: 1 s, 2 s, 4 s… up to 10 s, with ±20% jitter so tabs don't arrive together. */
const delay = (attempt: number) => Math.min(10_000, 1000 * 2 ** attempt) * (0.8 + Math.random() * 0.4);

/**
 * Keeps one presence socket open to the API. When it drops (restart, crash,
 * network) the app is marked as reconnecting: queries pause, requests are
 * refused without being sent, and a link clicked meanwhile waits. The socket
 * keeps trying quietly and, once it opens, everything resumes and refetches.
 * A socket failing to connect is the only trace in the console: no 500s.
 */
export function ConnectionWatch() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const userId = useMe().user.id;
  const pending = useRef<string | null>(null);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let attempt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    // Reconnected once after a session swap: a second 4001 at once means signed out.
    let rotated = false;

    const open = () => {
      clearTimeout(retry);
      if (stopped || ws) return;
      const socket = new WebSocket(wsUrl("/ws/presence"));
      ws = socket;
      socket.onopen = () => {
        attempt = 0;
        // Open with the current session: a later 4001 may be another rotation.
        setTimeout(() => {
          if (ws === socket) rotated = false;
        }, 1000);
        connection.set("online");
        const href = pending.current;
        pending.current = null;
        if (href) router.push(href);
      };
      // The API says something changed in an environment, whoever caused it: containers
      // (Docker events) or jobs (a deploy, a pull or a bulk action started or ended). Whatever is on
      // screen about it refetches now, not at its next poll. Only "what changed", never data.
      socket.onmessage = (event) => {
        let message: { type?: string; envId?: string };
        try {
          message = JSON.parse(String(event.data)) as typeof message;
        } catch {
          return;
        }
        const envId = message.envId;
        if (typeof envId !== "string") return;
        if (message.type === "containers") {
          void queryClient.invalidateQueries({ queryKey: containerKeys.all(envId) });
          void queryClient.invalidateQueries({ queryKey: stackKeys.list(envId) });
          void queryClient.invalidateQueries({ queryKey: [...stackKeys.all(envId), "detail"] });
          void queryClient.invalidateQueries({ queryKey: dashboardKeys.fleet });
        } else if (message.type === "jobs") {
          void queryClient.invalidateQueries({ queryKey: stackKeys.list(envId) });
          void queryClient.invalidateQueries({ queryKey: resourceKeys.pulls(envId) });
          void queryClient.invalidateQueries({ queryKey: bulkKeys.latest(envId) });
        }
      };
      socket.onclose = (event) => {
        if (ws === socket) ws = null;
        if (stopped) return;
        if (event.code === WS_CLOSE.sessionRevoked) {
          // The API is up and says this socket's session is gone. It may have been
          // replaced rather than ended (turning two-factor on or off swaps the
          // session for a new one). Only the API's word counts: reconnect once if
          // it reports a valid session for this same user. Anything else (no
          // session: revoked, reset from the CLI, account disabled; or someone
          // else's session in this browser) goes to the login page.
          connection.set("online");
          void authClient.getSession({ query: { disableCookieCache: true } }).then(
            ({ data }) => {
              if (stopped) return;
              if (data?.session && data.user.id === userId && !rotated) {
                rotated = true;
                open();
              } else if (data?.session) {
                // Another user's session: a full load, so nothing of this user's
                // stays in memory (query cache, router cache).
                window.location.replace("/login");
              } else {
                router.replace("/login");
                router.refresh();
              }
            },
            () => {
              if (!stopped) retry = setTimeout(open, delay(attempt++));
            },
          );
          return;
        }
        rotated = false;
        connection.set("reconnecting");
        retry = setTimeout(open, delay(attempt++));
      };
    };

    // The browser knows about its own network: try at once when it's back.
    const onOnline = () => {
      attempt = 0;
      open();
    };
    const onOffline = () => ws?.close();

    // A link clicked while reconnecting would load a page the server can't
    // render: hold it, and open it once Rampart is back.
    const onClick = (event: MouseEvent) => {
      if (connection.get() !== "reconnecting") return;
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = (event.target as Element | null)?.closest?.("a[href]");
      if (!(link instanceof HTMLAnchorElement) || link.target === "_blank" || link.hasAttribute("download")) return;
      const url = new URL(link.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      event.preventDefault();
      event.stopPropagation();
      pending.current = url.pathname + url.search + url.hash;
      window.dispatchEvent(new CustomEvent(HELD_LINK, { detail: url.pathname }));
    };

    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    document.addEventListener("click", onClick, true);
    open();
    return () => {
      stopped = true;
      clearTimeout(retry);
      ws?.close();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      document.removeEventListener("click", onClick, true);
      connection.set("online");
    };
  }, [router, userId, queryClient]);

  return null;
}

const HELD_LINK = "rampart:held-link";

/**
 * The strip at the top of the main panel while Rampart is unreachable. Calm on
 * purpose: nothing the user did is lost, and it goes away on its own.
 */
export function ReconnectingStrip() {
  const status = useConnection();
  const pathname = usePathname();
  const [shown, setShown] = useState(false);
  const [held, setHeld] = useState<string | null>(null);

  useEffect(() => {
    if (status === "online") {
      setShown(false);
      setHeld(null);
      return;
    }
    const t = setTimeout(() => setShown(true), GRACE_MS);
    return () => clearTimeout(t);
  }, [status]);

  useEffect(() => {
    const onHeld = (e: Event) => setHeld((e as CustomEvent<string>).detail);
    window.addEventListener(HELD_LINK, onHeld);
    return () => window.removeEventListener(HELD_LINK, onHeld);
  }, []);

  return (
    // Always in the page, so screen readers hear the change when the text arrives.
    <div role="status" aria-live="polite" className="shrink-0">
      {shown && (
        <div className="reconnecting-strip flex h-8 items-center gap-2 border-b border-border bg-group-header px-4 text-xs text-muted-foreground">
          <span aria-hidden="true" className="status-pulse size-1.5 shrink-0 rounded-full bg-status-restarting" />
          <span className="text-foreground">Reconnecting to Rampart…</span>
          <span className="truncate">
            {held && held !== pathname
              ? "The page you opened loads once it's back."
              : "This page stays as it is and catches up once it's back."}
          </span>
        </div>
      )}
    </div>
  );
}
