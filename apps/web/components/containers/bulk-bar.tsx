"use client";

import { type BulkOperation, type ContainerSummary, containerSkipReason } from "@rampart/shared";
import { toast } from "@rampart/ui/components/toast";
import { PlayIcon, RotateCwIcon, SquareIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { BulkBar } from "@/components/bulk/bar";
import { BulkConfirmDialog, BulkRemoveDialog, type NamedRow } from "@/components/bulk/dialogs";
import { useBulk } from "@/components/bulk/provider";
import { useBulkStart } from "@/components/bulk/use-bulk-start";
import { partition } from "@/lib/bulk";
import { useHostChange } from "@/lib/permissions";
import type { Selection } from "@/lib/selection";

type Asked = Extract<BulkOperation, `containers.${string}`>;

const itemOf = (c: ContainerSummary) => ({ id: c.id, name: c.name });
const rowOf = (c: ContainerSummary): NamedRow => ({ key: c.id, name: c.name });

const DESCRIPTION: Record<Exclude<Asked, "containers.start">, string> = {
  "containers.stop": "What they serve goes down until they're started again.",
  "containers.restart": "Each one is down for a moment while it restarts.",
  "containers.remove": "The containers are deleted, with anything written inside them. Their images and volumes stay.",
};

/** Start, stop, restart and remove the containers picked in the list. */
export function ContainersBulkBar({ envId, selection, rows }: { envId: string; selection: Selection; /** The containers on screen. */ rows: ContainerSummary[] }) {
  const operate = useHostChange("containers:operate", envId);
  const manage = useHostChange("containers:manage", envId);
  const bulk = useBulk();
  const start = useBulkStart(envId);
  // The containers as they were when the dialog opened: what was read is what is asked for.
  const [asking, setAsking] = useState<{ operation: Exclude<Asked, "containers.start">; items: ContainerSummary[] } | null>(null);
  const [force, setForce] = useState(false);

  const picked = () => rows.filter((c) => selection.ids.has(c.id));
  const ask = (operation: Exclude<Asked, "containers.start">) => {
    setForce(false);
    setAsking({ operation, items: picked() });
  };

  async function startPicked() {
    const items = picked();
    if (items.every((c) => containerSkipReason("containers.start", c) !== null)) {
      toast.add({ type: "info", title: "Nothing to start", description: items.length === 1 ? "It's already running." : `All ${items.length} are already running.` });
      return;
    }
    if (await start("containers.start", { items: items.map(itemOf) })) selection.clear();
  }

  const { takes, leaves } = partition(asking?.items ?? [], (c) => (asking ? containerSkipReason(asking.operation, c, { force }) : null));
  // What Force adds: running containers, never Rampart's own or the agent.
  const forceable = asking?.operation === "containers.remove" ? asking.items.filter((c) => containerSkipReason("containers.remove", c) !== null && containerSkipReason("containers.remove", c, { force: true }) === null).length : 0;
  const lists = { takes: takes.map(rowOf), leaves: leaves.map((l) => ({ ...rowOf(l.item), note: l.reason })) };

  return (
    <>
      <BulkBar
        of="containers"
        selection={selection}
        shown={rows.map((c) => c.id)}
        actions={[
          { label: "Start", icon: <PlayIcon data-icon="inline-start" />, reason: operate.reason, onClick: () => void startPicked() },
          { label: "Stop", icon: <SquareIcon data-icon="inline-start" />, reason: operate.reason, onClick: () => ask("containers.stop") },
          { label: "Restart", icon: <RotateCwIcon data-icon="inline-start" />, reason: operate.reason, onClick: () => ask("containers.restart") },
          { label: "Remove…", icon: <Trash2Icon data-icon="inline-start" />, reason: manage.reason, destructive: true, onClick: () => ask("containers.remove") },
        ]}
      />
      {asking && asking.operation !== "containers.remove" && (
        <BulkConfirmDialog
          kind={asking.operation}
          description={DESCRIPTION[asking.operation]}
          {...lists}
          onClose={() => setAsking(null)}
          onConfirm={async () => {
            const started = await start(asking.operation, { items: takes.map(itemOf) });
            if (started) selection.clear();
            return started;
          }}
        />
      )}
      {asking?.operation === "containers.remove" && (
        <BulkRemoveDialog
          kind="containers.remove"
          description={DESCRIPTION["containers.remove"]}
          {...lists}
          force={
            forceable > 0
              ? { label: `Force: also remove the ${forceable === 1 ? "one that is" : `${forceable} that are`} running (killed first)`, checked: force, onChange: setForce }
              : undefined
          }
          onClose={() => setAsking(null)}
          onConfirm={async () => {
            await bulk.start(envId, "containers.remove", { items: takes.map(itemOf), force });
            selection.clear();
          }}
        />
      )}
    </>
  );
}
