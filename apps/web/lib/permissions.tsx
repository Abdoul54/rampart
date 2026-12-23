"use client";

import { can, type EnvironmentView, type Me, type Permission } from "@rampart/shared";
import { toast } from "@rampart/ui/components/toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { environmentsQuery } from "./environments";
import { claimPage, watchOtherTabs } from "./page-user";
import { dropGuards } from "./unsaved";
import { useConnection } from "./use-connection";

const MeContext = createContext<Me | null>(null);
/** The environment list the layout fetched for this page: the same on the server and in hydration. */
const EnvironmentsSnapshot = createContext<EnvironmentView[] | null>(null);

export function MeProvider({ me, environments = null, children }: { me: Me; environments?: EnvironmentView[] | null; children: React.ReactNode }) {
  // Who the page was loaded for, not who a later refresh of the layout names. Before the first request goes out.
  const [owner] = useState(() => {
    if (typeof window !== "undefined") claimPage(me.user.id, dropGuards);
    return me.user.id;
  });
  useEffect(() => {
    const release = claimPage(owner, dropGuards);
    const stop = watchOtherTabs(owner);
    return () => {
      stop();
      release();
    };
  }, [owner]);
  return (
    <MeContext.Provider value={me}>
      <EnvironmentsSnapshot.Provider value={environments}>{children}</EnvironmentsSnapshot.Provider>
    </MeContext.Provider>
  );
}

export function useMe(): Me {
  const me = useContext(MeContext);
  if (!me) throw new Error("useMe() outside MeProvider");
  return me;
}

/**
 * Same check the API enforces (shared `can()`), so environment-scoped grants
 * count. Only hides or disables UI: the API is the authority.
 */
export function useCan(permission: Permission, envId: string | null = null): boolean {
  return can(useMe().roles, permission, envId);
}

/** Shown on an action a read-only agent would refuse. */
export const READ_ONLY_AGENT_REASON = "This agent is read-only";

/**
 * The environment is an agent that reports read-only: changes on its host
 * (lifecycle, terminals, stack jobs, pulls, removals, prunes) are disabled up
 * front. Display only, like the mode itself: the agent's allowlist refuses
 * them whatever the UI does. Reads the environment list the switcher keeps.
 */
export function useReadOnlyAgent(envId: string | null): boolean {
  // Seeded with the layout's snapshot: the server render and hydration agree (the switcher seeds the same list).
  const snapshot = useContext(EnvironmentsSnapshot);
  const { data } = useQuery({ ...environmentsQuery(), enabled: envId !== null, ...(snapshot ? { initialData: snapshot } : {}) });
  const env = envId ? data?.find((e) => e.id === envId) : undefined;
  return env?.type === "agent" && env.agent?.mode === "read-only";
}

/** Shown on an action that can't reach the host now. */
export const RECONNECTING_REASON = "Rampart is reconnecting";

/** Why nothing can change on this environment's host right now, whatever the role: a read-only agent, or an outage. */
export function useHostBlocked(envId: string | null): string | null {
  const readOnly = useReadOnlyAgent(envId);
  const reconnecting = useConnection() === "reconnecting";
  if (readOnly) return READ_ONLY_AGENT_REASON;
  return reconnecting ? RECONNECTING_REASON : null;
}

export interface HostChange {
  /** The role allows it, and the agent isn't read-only: offer it. Holds through an outage, so nothing disappears. */
  offered: boolean;
  /** It can be done now: enable it. */
  allowed: boolean;
  /** Why not (the role, a read-only agent, an outage), said beside or on the disabled control. */
  reason: string | null;
}

/** Can this user change the environment's Docker host this way? */
export function useHostChange(permission: Permission, envId: string | null): HostChange {
  const permitted = useCan(permission, envId);
  const blocked = useHostBlocked(envId);
  if (!permitted) return { offered: false, allowed: false, reason: REQUIRED_ROLE[permission] ? `Needs the ${REQUIRED_ROLE[permission]} role` : null };
  return { offered: blocked !== READ_ONLY_AGENT_REASON, allowed: blocked === null, reason: blocked };
}

/** Role needed for a permission, for "you need…" hints. */
export const REQUIRED_ROLE: Partial<Record<Permission, string>> = {
  "containers:operate": "operator or admin",
  "containers:manage": "admin",
  "environments:manage": "admin",
};

/** Socket close reasons that mean the user's access changed under them. */
const ACCESS_CHANGED = new Set(["permission_revoked", "session_revoked"]);
const REFRESH_DEDUPE_MS = 2000;
let lastRefreshAt = 0;

/**
 * For WebSocket consumers: call with the close reason. When access changed,
 * re-render the server components (which re-fetch `me`, so tabs and actions
 * follow at once; a revoked session redirects to log in) and refetch client
 * data. Several sockets closing together refresh once.
 */
export function useAccessChangeHandler(): (reason: string) => void {
  const router = useRouter();
  const queryClient = useQueryClient();
  return useCallback(
    (reason: string) => {
      if (!ACCESS_CHANGED.has(reason)) return;
      const now = Date.now();
      if (now - lastRefreshAt < REFRESH_DEDUPE_MS) return;
      lastRefreshAt = now;
      if (reason === "permission_revoked") toast.add({ title: "Your access changed", description: "This page now shows what you can still use." });
      router.refresh();
      void queryClient.invalidateQueries();
    },
    [router, queryClient],
  );
}
