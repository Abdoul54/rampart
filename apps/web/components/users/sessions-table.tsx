"use client";

import type { SessionView } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { RelativeTime } from "@/components/relative-time";
import { userAgentLabel } from "@/lib/users";

/** Sessions as 40px rows: device, IP, created, last active; revoke per row. */
export function SessionsTable({
  sessions,
  onRevoke,
  busy,
}: {
  sessions: SessionView[];
  onRevoke: (session: SessionView) => void;
  busy?: string | null;
}) {
  if (!sessions.length) return <p className="px-4 py-3 text-sm text-muted-foreground">No active sessions.</p>;
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="h-8 bg-group-header text-left text-xs text-muted-foreground">
          <th className="px-4 font-medium">Device</th>
          <th className="px-4 font-medium">IP address</th>
          <th className="px-4 font-medium">Signed in</th>
          <th className="px-4 font-medium">Last active</th>
          <th className="w-24 px-4">
            <span className="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {sessions.map((s) => (
          <tr key={s.id} className="h-10 border-b border-row-divider">
            <td className="px-4" title={s.userAgent ?? undefined}>
              {userAgentLabel(s.userAgent)}
              {s.current && <span className="ml-2 text-xs text-muted-foreground">This device</span>}
            </td>
            <td className="px-4 font-mono text-xs text-muted-foreground">{s.ipAddress ?? "unknown"}</td>
            <td className="px-4 text-xs text-muted-foreground">
              <RelativeTime iso={s.createdAt} />
            </td>
            <td className="px-4 text-xs text-muted-foreground">
              <RelativeTime iso={s.lastActiveAt} />
            </td>
            <td className="px-4 text-right">
              {!s.current && (
                <Button variant="ghost" size="sm" disabled={busy === s.id} onClick={() => onRevoke(s)}>
                  Revoke
                </Button>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
