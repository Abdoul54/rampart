"use client";

import type { Permission } from "@rampart/shared";
import { READ_ONLY_AGENT_REASON, useCan, useReadOnlyAgent } from "@/lib/permissions";

/**
 * Where the header's change actions would be: says why they're missing on a
 * read-only agent. Only for users who could otherwise use them (anyone else
 * never saw them).
 */
export function ReadOnlyAgentNote({ envId, permission }: { envId: string; permission: Permission }) {
  const permitted = useCan(permission, envId);
  const readOnly = useReadOnlyAgent(envId);
  if (!permitted || !readOnly) return null;
  return <span className="text-xs text-muted-foreground">{READ_ONLY_AGENT_REASON}</span>;
}
