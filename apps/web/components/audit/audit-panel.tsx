"use client";

import type { AuditEntryView } from "@bulkhead/shared";
import { Spinner } from "@bulkhead/ui/components/spinner";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { type AuditUrlFilters, auditRecentQuery } from "@/lib/audit";
import { AuditEntryRow, AuditHeaderRow } from "./entry-row";
import { AuditEntrySheet } from "./entry-sheet";

/**
 * A compact, embeddable slice of the audit log (overview "Recent activity",
 * container "Activity" tab). Only rendered for users with audit:read.
 */
export function AuditPanel({
  filters,
  limit,
  moreHref,
  compact = false,
  isPrevious,
  emptyText = "No activity recorded yet.",
}: {
  filters: AuditUrlFilters;
  limit: number;
  moreHref: string;
  compact?: boolean;
  isPrevious?: (entry: AuditEntryView) => boolean;
  emptyText?: string;
}) {
  const [open, setOpen] = useState<AuditEntryView | null>(null);
  const { data, isPending, error } = useQuery(auditRecentQuery(filters, limit));
  const entries = data?.entries ?? [];

  return (
    <div role="grid" aria-label="Audit entries">
      <AuditHeaderRow compact={compact} />
      {isPending && (
        <div className="flex items-center gap-2 px-4 py-4 text-sm text-muted-foreground">
          <Spinner /> Loading…
        </div>
      )}
      {error && <p className="px-4 py-4 text-sm text-severity-critical">Couldn&apos;t load activity.</p>}
      {!isPending && !error && entries.length === 0 && <p className="px-4 py-4 text-sm text-muted-foreground">{emptyText}</p>}
      {entries.map((e) => (
        <AuditEntryRow key={e.id} entry={e} onOpen={setOpen} compact={compact} previous={isPrevious?.(e) ?? false} active={open?.id === e.id} />
      ))}
      {entries.length > 0 && (
        <div className="px-4 py-2 text-xs">
          <Link href={moreHref} className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
            Open in audit log
          </Link>
        </div>
      )}
      <AuditEntrySheet entry={open} onClose={() => setOpen(null)} />
    </div>
  );
}
