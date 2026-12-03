"use client";

import { can, type Me, type Permission } from "@bulkhead/shared";
import { toast } from "@bulkhead/ui/components/toast";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext } from "react";

const MeContext = createContext<Me | null>(null);

export function MeProvider({ me, children }: { me: Me; children: React.ReactNode }) {
  return <MeContext.Provider value={me}>{children}</MeContext.Provider>;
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
