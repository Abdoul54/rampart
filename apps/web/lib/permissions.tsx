"use client";

import { can, type Me, type Permission } from "@bulkhead/shared";
import { createContext, useContext } from "react";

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
