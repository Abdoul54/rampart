"use client";

import type { NetworkSummary } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Input } from "@rampart/ui/components/input";
import { RollingNumber } from "@rampart/ui/components/rolling-number";
import { useQuery } from "@tanstack/react-query";
import { SearchIcon, Trash2Icon } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { PageHeader } from "@/components/shell/page-header";
import { ReadOnlyAgentNote } from "@/components/agents/read-only-note";
import { ListKeys, SelectButton } from "@/components/bulk/bar";
import { useCan, useHostChange } from "@/lib/permissions";
import { useSelection } from "@/lib/selection";
import { networksQuery } from "@/lib/resources";
import { noun } from "@/lib/words";
import { PruneDialog } from "./prune-dialog";
import { NETWORKS, RemoveBar } from "./remove-bar";
import { isTypingTarget, type NarrowColumns, resourceColumns, ResourceTable, RowLink } from "./resource-table";
import { EmptyState } from "@/components/empty-state";

const GROUPS = ["In use", "Unused", "Built-in"] as const;
const groupOf = (n: NetworkSummary) => (n.builtIn ? "Built-in" : n.containers > 0 ? "In use" : "Unused");

const col = resourceColumns<NetworkSummary>();
const columns = col.columns([
  col.accessor("name", {
    header: "Network",
    sortFn: "alphanumeric",
    cell: (info) => {
      const n = info.row.original;
      return (
        <span className="flex min-w-0 items-center gap-2">
          <RowLink className="font-mono text-xs text-foreground">{n.name}</RowLink>
          {n.internal && <span className="shrink-0 text-xs text-muted-foreground">internal</span>}
          {n.isSelf && <span className="shrink-0 text-xs text-muted-foreground">· this Rampart</span>}
        </span>
      );
    },
  }),
  col.accessor((n) => n.project ?? "", {
    id: "project",
    header: "Stack",
    sortFn: "alphanumeric",
    cell: (info) => <span className="truncate font-mono text-xs text-muted-foreground">{info.getValue() || "—"}</span>,
  }),
  col.accessor("driver", {
    header: "Driver",
    sortFn: "alphanumeric",
    cell: (info) => <span className="truncate font-mono text-xs text-muted-foreground">{info.getValue()}</span>,
  }),
  col.accessor((n) => n.subnets.join(", "), {
    id: "subnet",
    header: "Subnet",
    sortFn: "alphanumeric",
    cell: (info) => <span className="truncate font-mono text-xs text-muted-foreground">{info.getValue() || "—"}</span>,
  }),
  col.accessor((n) => n.created ?? "", {
    id: "created",
    header: "Created",
    sortFn: "alphanumeric",
    cell: (info) => (
      <span className="text-xs text-muted-foreground">
        <RelativeTime iso={info.row.original.created} fallback="—" />
      </span>
    ),
  }),
  col.accessor("containers", {
    header: "Containers",
    sortFn: "basic",
    cell: (info) => <span className="text-xs tabular-nums text-muted-foreground">{info.getValue() || "—"}</span>,
  }),
]);

const GRID = "grid-cols-[minmax(12rem,2fr)_minmax(6rem,1fr)_5rem_minmax(8rem,1fr)_7rem_6rem]";
/** Phone (below md): what tells rows apart; the detail has the rest. */
const NARROW: NarrowColumns = { keep: ["name", "containers"], grid: "max-md:grid-cols-[minmax(0,1fr)_5.5rem]" };

export function NetworksList({ envId, envName, initial }: { envId: string; envName: string; initial: NetworkSummary[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const manage = useHostChange("resources:manage", envId);
  // Offered to whoever may remove; on a read-only agent the bar says why it can't.
  const canSelect = useCan("resources:manage", envId);
  const picked = useSelection();
  const selection = canSelect ? picked : undefined;
  const { data: networks } = useQuery({ ...networksQuery(envId), initialData: initial });
  const [search, setSearch] = useState("");
  const [pruneOpen, setPruneOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const wantPrune = params.get("prune") === "1";
  const offerPrune = manage.offered;
  useEffect(() => {
    if (!wantPrune) return;
    if (offerPrune) setPruneOpen(true);
    router.replace(pathname, { scroll: false });
  }, [wantPrune, offerPrune, router, pathname]);

  const data = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? networks.filter((n) => n.name.toLowerCase().includes(q) || n.id.startsWith(q) || n.subnets.some((s) => s.includes(q))) : networks;
  }, [networks, search]);
  const unused = networks.filter((n) => !n.builtIn && n.containers === 0).length;

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;
      if (event.key === "/") {
        event.preventDefault();
        searchRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      <PageHeader title="Networks">
        <ReadOnlyAgentNote envId={envId} permission="resources:manage" />
        {manage.offered && (
          <Button variant="ghost" size="sm" disabled={!manage.allowed} title={manage.reason ?? undefined} onClick={() => setPruneOpen(true)}>
            <Trash2Icon data-icon="inline-start" />
            Prune…
          </Button>
        )}
      </PageHeader>

      <div className="flex h-9 shrink-0 items-center gap-5 border-b border-row-divider px-4 text-xs text-muted-foreground">
        <span>
          <RollingNumber value={networks.length} className="font-medium text-foreground" /> {noun(networks.length, "network")}
        </span>
        <span>
          <RollingNumber value={unused} className="font-medium text-foreground" /> unused
        </span>
        <span>
          <RollingNumber value={networks.filter((n) => n.internal).length} className="font-medium text-foreground" /> internal
        </span>
      </div>

      <div className="flex items-center gap-2 border-b border-border px-4 py-2">
        <div className="relative w-full md:w-72">
          <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={searchRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setSearch("");
                e.currentTarget.blur();
              }
            }}
            placeholder="Search name, id or subnet  /"
            aria-label="Search networks"
            className="h-7 pl-8 text-xs"
          />
        </div>
        {selection && <SelectButton selection={selection} />}
        <ListKeys selectable={selection !== undefined} className="ml-auto" />
      </div>

      <ResourceTable
        label="Networks"
        columns={columns}
        data={data}
        grid={GRID}
        narrow={NARROW}
        getRowId={(n) => n.id}
        selection={selection}
        nameOf={(n) => n.name}
        bar={selection && <RemoveBar envId={envId} of={NETWORKS} selection={selection} rows={data} />}
        groupOf={groupOf}
        groups={GROUPS}
        hrefOf={(n) => `/env/${envId}/networks/${n.id}`}
        initialSorting={[{ id: "name", desc: false }]}
        empty={
          <EmptyState
            title="Nothing matches"
            description={search.trim() ? `No network name contains “${search.trim()}”.` : "Docker reported no networks: the host may still be starting."}
            action={search.trim() ? { label: "Clear search", onClick: () => setSearch("") } : undefined}
          />
        }
      />

      <PruneDialog envId={envId} envName={envName} kind="networks" open={pruneOpen} onOpenChange={setPruneOpen} />
    </>
  );
}
