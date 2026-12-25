"use client";

import { BULK_MAX_ITEMS, type WaitingScan } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Spinner } from "@rampart/ui/components/spinner";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useBulk } from "@/components/bulk/provider";
import { RelativeTime } from "@/components/relative-time";
import { useCan } from "@/lib/permissions";
import { reportError } from "@/lib/report-error";
import { TRIGGER_LABEL, vulnApi, vulnKeys, waitingScansQuery } from "@/lib/vulnerabilities";
import { noun } from "@/lib/words";

const nameOf = (s: WaitingScan) => s.imageRef ?? s.imageId.slice(7, 19);

/**
 * The scans that wait for the environment's agent, shown when its images
 * can't be listed (the agent isn't connected). They run once it is back,
 * unless they're cancelled here.
 */
export function WaitingScans({ envId }: { envId: string }) {
  const queryClient = useQueryClient();
  const bulk = useBulk();
  const canCancel = useCan("scans:run", envId);
  const { data } = useQuery(waitingScansQuery(envId));
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());
  const scans = (data ?? []).filter((s) => s.waitingForAgent);
  if (scans.length === 0) return null;

  async function cancel(targets: WaitingScan[]) {
    const ids = targets.map((s) => s.imageId);
    setCancelling(new Set(ids));
    try {
      bulk.report("scans.cancel", await vulnApi.cancelScans(envId, ids));
    } catch (e) {
      reportError("Couldn't cancel", e);
    } finally {
      await queryClient.invalidateQueries({ queryKey: vulnKeys.waiting(envId) });
      setCancelling(new Set());
    }
  }

  return (
    <section aria-labelledby="waiting-scans">
      <div className="flex min-h-10 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-y border-border bg-group-header px-4 py-1.5">
        <h2 id="waiting-scans" className="text-xs font-medium text-foreground">
          {scans.length} {noun(scans.length, "scan")} waiting for the agent
        </h2>
        {canCancel && scans.length > 1 && (
          <Button variant="ghost" size="sm" disabled={cancelling.size > 0} onClick={() => void cancel(scans.slice(0, BULK_MAX_ITEMS))}>
            {cancelling.size > 1 && <Spinner data-icon="inline-start" />}
            Cancel all
          </Button>
        )}
      </div>
      <p className="px-4 py-2 text-xs text-muted-foreground">
        They run when the agent connects again, however long that takes. A cancelled scan isn&apos;t queued again by itself, but the daily rescan still covers images in use.
      </p>
      <ul aria-labelledby="waiting-scans">
        {scans.map((s) => (
          <li key={s.id} className="flex min-h-10 touch:min-h-11 items-center gap-3 border-t border-row-divider px-4 text-xs">
            <span className="min-w-0 flex-1 truncate font-mono text-foreground">{nameOf(s)}</span>
            <span className="shrink-0 text-muted-foreground max-md:hidden">
              {TRIGGER_LABEL[s.trigger]}
              {s.requestedBy && ` by ${s.requestedBy.name}`}
            </span>
            <span className="shrink-0 text-muted-foreground max-md:hidden">
              queued <RelativeTime iso={s.queuedAt} />
            </span>
            {canCancel && (
              <Button variant="ghost" size="sm" aria-label={`Cancel the scan of ${nameOf(s)}`} disabled={cancelling.size > 0} onClick={() => void cancel([s])}>
                {cancelling.size === 1 && cancelling.has(s.imageId) && <Spinner data-icon="inline-start" />}
                Cancel
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
