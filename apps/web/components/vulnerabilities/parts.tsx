"use client";

import type {
  ScanStatus,
  SeverityCounts5,
  VulnSeverity,
} from "@bulkhead/shared";
import { Button } from "@bulkhead/ui/components/button";
import { Spinner } from "@bulkhead/ui/components/spinner";
import { toast } from "@bulkhead/ui/components/toast";
import { cn } from "@bulkhead/ui/lib/utils";
import { useQueryClient } from "@tanstack/react-query";
import { ScanSearchIcon } from "lucide-react";
import { useState } from "react";
import { ApiRequestError } from "@/lib/api/errors";
import {
  SCAN_STATUS_LABEL,
  VULN_SEVERITY_BG,
  VULN_SEVERITY_LABEL,
  VULN_SEVERITY_TEXT,
  vulnApi,
  vulnKeys,
} from "@/lib/vulnerabilities";

export const COUNT_SEVERITIES = ["critical", "high", "medium", "low"] as const;

/** Severity is never colour alone: dot + label. */
export function VulnSeverityLabel({
  severity,
  className,
}: {
  severity: VulnSeverity;
  className?: string;
}) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs", className)}>
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          VULN_SEVERITY_BG[severity],
        )}
      />
      <span className={VULN_SEVERITY_TEXT[severity]}>
        {VULN_SEVERITY_LABEL[severity]}
      </span>
    </span>
  );
}

/** One count cell: muted when zero, coloured number otherwise (the column header names the severity). */
export function CountCell({
  value,
  severity,
}: {
  value: number | null | undefined;
  severity: VulnSeverity;
}) {
  if (value === null || value === undefined)
    return <span className="text-xs text-muted-foreground">—</span>;
  return (
    <span
      aria-label={`${value} ${VULN_SEVERITY_LABEL[severity].toLowerCase()}`}
      className={cn(
        "font-mono text-xs tabular-nums",
        value > 0 ? VULN_SEVERITY_TEXT[severity] : "text-muted-foreground",
      )}
    >
      {value}
    </span>
  );
}

/** "3 Critical · 9 High …" for summaries. */
export function VulnCountsText({
  counts,
  className,
}: {
  counts: SeverityCounts5;
  className?: string;
}) {
  const parts = COUNT_SEVERITIES.filter((s) => counts[s] > 0);
  if (!parts.length)
    return (
      <span className={cn("text-xs text-muted-foreground", className)}>
        No known vulnerabilities
      </span>
    );
  return (
    <span
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground",
        className,
      )}
    >
      {parts.map((s) => (
        <span key={s} className="inline-flex items-center gap-1.5">
          <span className="font-medium text-foreground tabular-nums">
            {counts[s]}
          </span>
          <VulnSeverityLabel severity={s} />
        </span>
      ))}
    </span>
  );
}

export function ScanStatusLabel({
  status,
  error,
  stale,
}: {
  status: ScanStatus | "not_scanned";
  error?: string | null;
  stale?: boolean;
}) {
  return (
    <span
      title={
        error ??
        (stale
          ? "Scanned with an older vulnerability database: a rescan is queued by the daily sweep"
          : undefined)
      }
      className={cn(
        "inline-flex items-center gap-1.5 text-xs",
        status === "failed"
          ? "text-severity-high"
          : status === "done"
            ? "text-muted-foreground"
            : "text-foreground",
      )}
    >
      {(status === "queued" || status === "scanning") && (
        <Spinner className="size-3" />
      )}
      {SCAN_STATUS_LABEL[status]}
      {status === "done" && stale && (
        <span className="text-muted-foreground">· older DB</span>
      )}
    </span>
  );
}

/** Queue a manual scan (always runs, even if the image was scanned on the current DB). */
export function ScanNowButton({
  envId,
  imageId,
  label = "Scan now",
  variant = "secondary",
}: {
  envId: string;
  imageId: string;
  label?: string;
  variant?: "secondary" | "ghost";
}) {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState(false);
  async function scan() {
    setPending(true);
    try {
      const { outcome } = await vulnApi.scan(envId, imageId);
      toast.add({
        type: "success",
        title: outcome === "already_queued" ? "Already queued" : "Scan queued",
        description: "Results appear here when the scan finishes.",
      });
      void queryClient.invalidateQueries({ queryKey: vulnKeys.all(envId) });
      void queryClient.invalidateQueries({ queryKey: vulnKeys.scanner });
    } catch (e) {
      const description =
        e instanceof ApiRequestError && e.status === 429
          ? "Too many scans requested: try again in a minute."
          : e instanceof Error
            ? e.message
            : undefined;
      toast.add({
        type: "error",
        title: "Couldn't queue the scan",
        description,
      });
    } finally {
      setPending(false);
    }
  }
  return (
    <Button
      variant={variant}
      size="sm"
      onClick={() => void scan()}
      disabled={pending}
    >
      {pending ? (
        <Spinner data-icon="inline-start" />
      ) : (
        <ScanSearchIcon data-icon="inline-start" />
      )}
      {label}
    </Button>
  );
}
