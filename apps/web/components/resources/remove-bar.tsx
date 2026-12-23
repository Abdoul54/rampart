"use client";

import { type BulkInput, type BulkItem, imageDisplayName, type ImageSummary, imageSkipReason, type NetworkSummary, networkSkipReason, type VolumeSummary, volumeSkipReason } from "@rampart/shared";
import { Trash2Icon } from "lucide-react";
import { useState } from "react";
import { BulkBar } from "@/components/bulk/bar";
import { BulkRemoveDialog, type NamedRow } from "@/components/bulk/dialogs";
import { useBulk } from "@/components/bulk/provider";
import { type BulkKind, partition } from "@/lib/bulk";
import { useHostChange } from "@/lib/permissions";
import type { ResourceKind } from "@/lib/resources";
import type { Selection } from "@/lib/selection";

const DESCRIPTION: Record<ResourceKind, string> = {
  images: "Docker has no undo, but an image that came from a registry can be pulled again.",
  volumes: "The volumes are deleted with the data in them. This can't be undone.",
  networks: "Containers can't be attached to them any more. A stack creates its own again when it's deployed.",
};

/** One kind of resource, as the dialog and the API need it. */
interface Kind<T> {
  kind: ResourceKind;
  itemOf: (row: T) => BulkItem;
  skip: (row: T, opts: { force: boolean }) => string | null;
}
export const IMAGES: Kind<ImageSummary> = { kind: "images", itemOf: (i) => ({ id: i.id, name: imageDisplayName(i) }), skip: imageSkipReason };
export const VOLUMES: Kind<VolumeSummary> = { kind: "volumes", itemOf: (v) => ({ id: v.name, name: v.name }), skip: volumeSkipReason };
export const NETWORKS: Kind<NetworkSummary> = { kind: "networks", itemOf: (n) => ({ id: n.id, name: n.name }), skip: networkSkipReason };

/** Remove the images, volumes or networks picked in the list. */
export function RemoveBar<T>({ envId, of, selection, rows }: { envId: string; of: Kind<T>; selection: Selection; /** The rows on screen. */ rows: T[] }) {
  const manage = useHostChange("resources:manage", envId);
  const bulk = useBulk();
  // As they were when the dialog opened: what was read is what is asked for.
  const [asking, setAsking] = useState<T[] | null>(null);
  const [force, setForce] = useState(false);
  const operation = `${of.kind}.remove` as const satisfies BulkKind;

  const { takes, leaves } = partition(asking ?? [], (row) => of.skip(row, { force }));
  const forceable = (asking ?? []).filter((row) => of.skip(row, { force: false }) !== null && of.skip(row, { force: true }) === null).length;
  const rowOf = (row: T): NamedRow => {
    const item = of.itemOf(row);
    return { key: item.id, name: item.name };
  };

  return (
    <>
      <BulkBar
        of={of.kind}
        selection={selection}
        shown={rows.map((r) => of.itemOf(r).id)}
        actions={[
          {
            label: "Remove…",
            icon: <Trash2Icon data-icon="inline-start" />,
            reason: manage.reason,
            destructive: true,
            onClick: () => {
              setForce(false);
              setAsking(rows.filter((r) => selection.ids.has(of.itemOf(r).id)));
            },
          },
        ]}
      />
      {asking && (
        <BulkRemoveDialog
          kind={operation}
          description={DESCRIPTION[of.kind]}
          takes={takes.map(rowOf)}
          leaves={leaves.map((l) => ({ ...rowOf(l.item), note: l.reason }))}
          force={
            forceable > 0
              ? { label: `Force: also remove the ${forceable === 1 ? "one" : forceable} with several tags, or used by a stopped container`, checked: force, onChange: setForce }
              : undefined
          }
          onClose={() => setAsking(null)}
          onConfirm={async () => {
            const input: BulkInput = { items: takes.map(of.itemOf), ...(force ? { force } : {}) };
            await bulk.start(envId, operation, input);
            selection.clear();
          }}
        />
      )}
    </>
  );
}
