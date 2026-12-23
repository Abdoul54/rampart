"use client";

import type { VolumeSummary } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Input } from "@rampart/ui/components/input";
import { Spinner } from "@rampart/ui/components/spinner";
import { RollingNumber } from "@rampart/ui/components/rolling-number";
import { ErrorText } from "@rampart/ui/components/notice-text";
import { useQuery } from "@tanstack/react-query";
import { DatabaseIcon, HardDriveIcon, SearchIcon, Trash2Icon } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { PageHeader } from "@/components/shell/page-header";
import { ApiRequestError } from "@/lib/api/errors";
import { ReadOnlyAgentNote } from "@/components/agents/read-only-note";
import { ListKeys, SelectButton } from "@/components/bulk/bar";
import { useCan, useHostChange } from "@/lib/permissions";
import { useSelection } from "@/lib/selection";
import { formatSize, volumeSizesQuery, volumesQuery } from "@/lib/resources";
import { noun } from "@/lib/words";
import { PruneDialog } from "./prune-dialog";
import { VOLUMES, RemoveBar } from "./remove-bar";
import { isTypingTarget, type NarrowColumns, resourceColumns, ResourceTable, RowLink } from "./resource-table";
import { EmptyState } from "@/components/empty-state";

type Row = VolumeSummary & { size: number | null };

const GROUPS = ["In use", "Unused", "Unused anonymous"] as const;
const groupOf = (v: Row) => (v.containers > 0 ? "In use" : v.anonymous ? "Unused anonymous" : "Unused");

/** Anonymous volumes have 64-hex names: show the start. */
const shortName = (v: VolumeSummary) => (v.anonymous && v.name.length === 64 ? `${v.name.slice(0, 12)}…` : v.name);

const col = resourceColumns<Row>();
const columns = col.columns([
  col.accessor("name", {
    header: "Volume",
    sortFn: "alphanumeric",
    cell: (info) => {
      const v = info.row.original;
      return (
        <span className="flex min-w-0 items-center gap-2" title={v.name}>
          <RowLink className={v.anonymous ? "font-mono text-xs text-muted-foreground" : "font-mono text-xs text-foreground"}>{shortName(v)}</RowLink>
          {v.isSelf && <span className="shrink-0 text-xs text-muted-foreground">· this Rampart</span>}
        </span>
      );
    },
  }),
  col.accessor((v) => v.project ?? "", {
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
  col.accessor((v) => v.size ?? -1, {
    id: "size",
    header: "Size",
    sortFn: "basic",
    cell: (info) => <span className="font-mono text-xs tabular-nums text-muted-foreground">{formatSize(info.row.original.size)}</span>,
  }),
  col.accessor((v) => v.created ?? "", {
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

const GRID = "grid-cols-[minmax(12rem,2fr)_minmax(6rem,1fr)_5rem_6rem_7rem_6rem]";
/** Phone (below md): what tells rows apart; the detail has the rest. */
const NARROW: NarrowColumns = { keep: ["name", "containers"], grid: "max-md:grid-cols-[minmax(0,1fr)_5.5rem]" };

export function VolumesList({ envId, envName, initial }: { envId: string; envName: string; initial: VolumeSummary[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const manage = useHostChange("resources:manage", envId);
  // Offered to whoever may remove; on a read-only agent the bar says why it can't.
  const canSelect = useCan("resources:manage", envId);
  const picked = useSelection();
  const selection = canSelect ? picked : undefined;
  const canCreateStack = useCan("stacks:manage", envId);
  const { data: volumes } = useQuery({ ...volumesQuery(envId), initialData: initial });
  const [showSizes, setShowSizes] = useState(false);
  const sizes = useQuery({ ...volumeSizesQuery(envId), enabled: showSizes });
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

  const data = useMemo<Row[]>(() => {
    const q = search.trim().toLowerCase();
    return volumes
      .filter((v) => !q || v.name.toLowerCase().includes(q) || (v.project ?? "").includes(q))
      .map((v) => ({ ...v, size: sizes.data?.sizes[v.name] ?? null }));
  }, [volumes, search, sizes.data]);

  const unused = volumes.filter((v) => v.containers === 0);
  const total = sizes.data ? Object.values(sizes.data.sizes).reduce<number>((s, v) => s + (v ?? 0), 0) : null;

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
      <PageHeader title="Volumes">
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
          <RollingNumber value={volumes.length} className="font-medium text-foreground" /> {noun(volumes.length, "volume")}
        </span>
        <span>
          <RollingNumber value={unused.length} className="font-medium text-foreground" /> unused
        </span>
        <span>
          <RollingNumber value={unused.filter((v) => v.anonymous).length} className="font-medium text-foreground" /> unused anonymous
        </span>
        {total !== null && (
          <span>
            <RollingNumber value={formatSize(total)} className="font-medium text-foreground" /> on disk
          </span>
        )}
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
            placeholder="Search name or stack  /"
            aria-label="Search volumes"
            className="h-7 pl-8 text-xs"
          />
        </div>
        <Button variant="outline" size="sm" onClick={() => (showSizes ? void sizes.refetch() : setShowSizes(true))} disabled={sizes.isFetching}>
          {sizes.isFetching ? <Spinner data-icon="inline-start" /> : <HardDriveIcon data-icon="inline-start" />}
          {showSizes && sizes.data ? "Refresh sizes" : "Show sizes"}
        </Button>
        {sizes.error && (
          <ErrorText as="span" className="text-xs">
            {sizes.error instanceof ApiRequestError ? sizes.error.message : "Couldn't compute sizes"}
          </ErrorText>
        )}
        {sizes.data && (
          <span className="text-xs text-muted-foreground">
            measured <RelativeTime iso={sizes.data.computedAt} />
          </span>
        )}
        {selection && <SelectButton selection={selection} />}
        <ListKeys selectable={selection !== undefined} className="ml-auto" />
      </div>

      <ResourceTable
        label="Volumes"
        columns={columns}
        data={data}
        grid={GRID}
        narrow={NARROW}
        getRowId={(v) => v.name}
        selection={selection}
        nameOf={(v) => v.name}
        bar={selection && <RemoveBar envId={envId} of={VOLUMES} selection={selection} rows={data} />}
        groupOf={groupOf}
        groups={GROUPS}
        hrefOf={(v) => `/env/${envId}/volumes/${encodeURIComponent(v.name)}`}
        initialSorting={[{ id: "name", desc: false }]}
        empty={
          volumes.length ? (
            <EmptyState title="Nothing matches" description={`No volume name contains “${search.trim()}”.`} action={{ label: "Clear search", onClick: () => setSearch("") }} />
          ) : (
            <EmptyState
              icon={<DatabaseIcon />}
              title="No volumes yet"
              description="Volumes keep a container's data across restarts and redeploys: databases, uploads, caches. A stack creates the ones its compose file declares."
              action={canCreateStack ? { label: "Create a stack", href: `/env/${envId}/stacks/new` } : undefined}
            />
          )
        }
      />

      <PruneDialog envId={envId} envName={envName} kind="volumes" open={pruneOpen} onOpenChange={setPruneOpen} />
    </>
  );
}
