"use client";

import type { ImagePruneMode } from "@bulkhead/shared";
import { Checkbox } from "@bulkhead/ui/components/checkbox";
import { ConfirmDestructiveDialog } from "@bulkhead/ui/components/confirm-destructive-dialog";
import { Field, FieldLabel } from "@bulkhead/ui/components/field";
import { Spinner } from "@bulkhead/ui/components/spinner";
import { toast } from "@bulkhead/ui/components/toast";
import { ToggleGroup, ToggleGroupItem } from "@bulkhead/ui/components/toggle-group";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiRequestError } from "@/lib/api/errors";
import { formatSize, KIND_LABEL, prunePreviewQuery, type ResourceKind, resourceApi, resourceKeys } from "@/lib/resources";

const DESCRIPTION: Record<ResourceKind, string> = {
  images: "Removes images no container uses. Docker has no undo; they can be pulled again.",
  volumes: "Deletes volumes no container uses, with their data. This can't be undone.",
  networks: "Removes networks no container is attached to. Built-in networks are never touched.",
};

/**
 * Prune with a preview of exactly what goes, confirmed by typing the
 * environment's name. Bulkhead's own resources are never in the list.
 */
export function PruneDialog({
  envId,
  envName,
  kind,
  open,
  onOpenChange,
}: {
  envId: string;
  envName: string;
  kind: ResourceKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<ImagePruneMode>("dangling");
  const [includeNamed, setIncludeNamed] = useState(false);
  const option = kind === "images" ? mode : kind === "volumes" ? (includeNamed ? "named" : "anonymous") : "all";
  const { data: preview, isPending, error } = useQuery({ ...prunePreviewQuery(envId, kind, option), enabled: open });
  const label = KIND_LABEL[kind];

  if (!open) return null;
  return (
    <ConfirmDestructiveDialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) {
          setMode("dangling");
          setIncludeNamed(false);
        }
      }}
      title={`Prune ${label.many}`}
      description={DESCRIPTION[kind]}
      confirmName={envName}
      actionLabel={preview ? `Remove ${preview.items.length} ${preview.items.length === 1 ? label.one : label.many}` : "Remove"}
      onConfirm={async (confirmName) => {
        try {
          const result = await resourceApi.prune(envId, kind, option, confirmName);
          const reclaimed = result.spaceReclaimed ? `, ${formatSize(result.spaceReclaimed)} reclaimed` : "";
          toast.add({
            type: result.skipped.length ? "warning" : "success",
            title: `Removed ${result.deleted.length} ${result.deleted.length === 1 ? label.one : label.many}${reclaimed}`,
            ...(result.skipped.length ? { description: `Skipped ${result.skipped.length}: ${result.skipped[0]?.reason ?? ""}` } : {}),
          });
        } finally {
          void queryClient.invalidateQueries({ queryKey: resourceKeys.all(envId, kind) });
        }
      }}
    >
      <div className="flex flex-col gap-3">
        {kind === "images" && (
          <ToggleGroup
            value={[mode]}
            onValueChange={(v: string[]) => v[0] && setMode(v[0] as ImagePruneMode)}
            variant="outline"
            size="sm"
            aria-label="Which images"
          >
            <ToggleGroupItem value="dangling">Dangling only</ToggleGroupItem>
            <ToggleGroupItem value="unused">All unused</ToggleGroupItem>
          </ToggleGroup>
        )}
        {kind === "volumes" && (
          <Field orientation="horizontal">
            <Checkbox id="prune-named" checked={includeNamed} onCheckedChange={(v) => setIncludeNamed(v === true)} />
            <FieldLabel htmlFor="prune-named" className="font-normal">
              Also delete unused <span className="font-medium">named</span> volumes (databases often live in these)
            </FieldLabel>
          </Field>
        )}
        <div className="rounded-md border border-border">
          <div className="flex h-8 items-center justify-between border-b border-border px-3 text-xs text-muted-foreground">
            <span>Will be removed</span>
            {preview && (
              <span className="tabular-nums">
                {preview.items.length} {preview.items.length === 1 ? label.one : label.many}
                {preview.totalBytes ? ` · up to ${formatSize(preview.totalBytes)}` : ""}
              </span>
            )}
          </div>
          <div className="max-h-48 overflow-auto py-1" role="list" aria-label={`${label.many} to remove`}>
            {isPending && (
              <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
                <Spinner /> Checking what&apos;s unused…
              </div>
            )}
            {error && (
              <p className="px-3 py-2 text-xs text-severity-critical">
                {error instanceof ApiRequestError ? error.message : "Couldn't compute the preview"}
              </p>
            )}
            {preview?.items.length === 0 && <p className="px-3 py-2 text-xs text-muted-foreground">Nothing to remove right now.</p>}
            {preview?.items.map((item) => (
              <div key={item.id} role="listitem" className="flex items-center justify-between gap-3 px-3 py-0.5 text-xs">
                <span className="truncate font-mono text-foreground">{item.name}</span>
                {item.size !== null && <span className="shrink-0 tabular-nums text-muted-foreground">{formatSize(item.size)}</span>}
              </div>
            ))}
          </div>
        </div>
      </div>
    </ConfirmDestructiveDialog>
  );
}
