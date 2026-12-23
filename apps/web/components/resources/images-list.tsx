"use client";

import { type ImagePullJob, type ImageSummary, imageDisplayName } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Input } from "@rampart/ui/components/input";
import { RollingNumber } from "@rampart/ui/components/rolling-number";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownToLineIcon, PackageIcon, SearchIcon, Trash2Icon } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { PageHeader } from "@/components/shell/page-header";
import { ReadOnlyAgentNote } from "@/components/agents/read-only-note";
import { ListKeys, SelectButton } from "@/components/bulk/bar";
import { useCan, useHostChange } from "@/lib/permissions";
import { useSelection } from "@/lib/selection";
import { formatSize, imagesQuery, pullsQuery } from "@/lib/resources";
import { noun } from "@/lib/words";
import { PruneDialog } from "./prune-dialog";
import { IMAGES, RemoveBar } from "./remove-bar";
import { PullDialog } from "./pull-dialog";
import { isTypingTarget, type NarrowColumns, resourceColumns, ResourceTable, RowLink } from "./resource-table";
import { EmptyState } from "@/components/empty-state";

const GROUPS = ["In use", "Unused", "Dangling"] as const;
const groupOf = (i: ImageSummary) => (i.containers > 0 ? "In use" : i.dangling ? "Dangling" : "Unused");

const col = resourceColumns<ImageSummary>();
const columns = col.columns([
  col.accessor((i) => imageDisplayName(i), {
    id: "name",
    header: "Image",
    sortFn: "alphanumeric",
    cell: (info) => {
      const i = info.row.original;
      return (
        <span className="flex min-w-0 items-center gap-2">
          <RowLink className={i.dangling ? "font-mono text-xs text-muted-foreground" : "font-mono text-xs text-foreground"}>{i.dangling ? "<none>" : info.getValue()}</RowLink>
          {i.tags.length > 1 && <span className="shrink-0 text-xs text-muted-foreground">+{i.tags.length - 1}</span>}
          {i.isSelf && <span className="shrink-0 text-xs text-muted-foreground">· this Rampart</span>}
        </span>
      );
    },
  }),
  col.accessor("shortId", {
    header: "ID",
    sortFn: "alphanumeric",
    cell: (info) => <span className="truncate font-mono text-xs text-muted-foreground">{info.getValue()}</span>,
  }),
  col.accessor("size", {
    header: "Size",
    sortFn: "basic",
    cell: (info) => <span className="font-mono text-xs tabular-nums text-muted-foreground">{formatSize(info.getValue())}</span>,
  }),
  col.accessor((i) => i.created ?? "", {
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
    cell: (info) => {
      const i = info.row.original;
      if (!i.containers) return <span className="text-xs text-muted-foreground">—</span>;
      return (
        <span className="text-xs tabular-nums text-muted-foreground">
          {i.containers}
          {i.runningContainers !== i.containers && ` (${i.runningContainers} running)`}
        </span>
      );
    },
  }),
]);

const GRID = "grid-cols-[minmax(12rem,2fr)_7.5rem_6rem_7rem_8rem]";
/** Phone (below md): what tells rows apart; the detail has the rest. */
const NARROW: NarrowColumns = { keep: ["name", "size"], grid: "max-md:grid-cols-[minmax(0,1fr)_5rem]" };

export function ImagesList({ envId, envName, initial }: { envId: string; envName: string; initial: ImageSummary[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const pull = useHostChange("images:pull", envId);
  const canPull = pull.offered;
  const manage = useHostChange("resources:manage", envId);
  // Offered to whoever may remove; on a read-only agent the bar says why it can't.
  const canSelect = useCan("resources:manage", envId);
  const picked = useSelection();
  const selection = canSelect ? picked : undefined;
  const { data: images } = useQuery({ ...imagesQuery(envId), initialData: initial });
  const { data: pulls = [] } = useQuery({ ...pullsQuery(envId), enabled: canPull });
  const [search, setSearch] = useState("");
  const [pullOpen, setPullOpen] = useState(false);
  const [following, setFollowing] = useState<ImagePullJob | null>(null);
  const [pruneOpen, setPruneOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const running = pulls.filter((p) => p.status === "running");

  // ⌘K opens these through the URL (?pull=1, ?prune=1).
  const wantPull = params.get("pull") === "1";
  const wantPrune = params.get("prune") === "1";
  const offerPrune = manage.offered;
  useEffect(() => {
    if (!wantPull && !wantPrune) return;
    if (wantPull && canPull) setPullOpen(true);
    if (wantPrune && offerPrune) setPruneOpen(true);
    router.replace(pathname, { scroll: false });
  }, [wantPull, wantPrune, canPull, offerPrune, router, pathname]);

  const data = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? images.filter((i) => i.tags.some((t) => t.toLowerCase().includes(q)) || i.id.includes(q)) : images;
  }, [images, search]);

  const totals = useMemo(() => {
    const unused = images.filter((i) => i.containers === 0);
    return {
      size: images.reduce((s, i) => s + i.size, 0),
      unused: unused.length,
      unusedSize: unused.reduce((s, i) => s + i.size, 0),
      dangling: images.filter((i) => i.dangling).length,
    };
  }, [images]);

  // p: pull, /: search.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;
      if (event.key === "/") {
        event.preventDefault();
        searchRef.current?.focus();
      } else if (event.key === "p" && pull.allowed) {
        event.preventDefault();
        setFollowing(null);
        setPullOpen(true);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pull.allowed]);

  return (
    <>
      <PageHeader title="Images">
        <ReadOnlyAgentNote envId={envId} permission="images:pull" />
        {manage.offered && (
          <Button variant="ghost" size="sm" disabled={!manage.allowed} title={manage.reason ?? undefined} onClick={() => setPruneOpen(true)}>
            <Trash2Icon data-icon="inline-start" />
            Prune…
          </Button>
        )}
        {canPull && (
          <Button
            size="sm"
            disabled={!pull.allowed}
            title={pull.reason ?? undefined}
            onClick={() => {
              setFollowing(null);
              setPullOpen(true);
            }}
          >
            <ArrowDownToLineIcon data-icon="inline-start" />
            Pull image
            <kbd className="ml-1 font-mono text-[10px] max-md:hidden text-primary-foreground/70">P</kbd>
          </Button>
        )}
      </PageHeader>

      <div className="flex h-9 shrink-0 items-center gap-5 border-b border-row-divider px-4 text-xs text-muted-foreground">
        <span>
          <RollingNumber value={images.length} className="font-medium text-foreground" /> {noun(images.length, "image")}
        </span>
        <span>
          <RollingNumber value={formatSize(totals.size)} className="font-medium text-foreground" /> total
        </span>
        <span>
          <RollingNumber value={totals.unused} className="font-medium text-foreground" /> unused ({formatSize(totals.unusedSize)})
        </span>
        <span>
          <RollingNumber value={totals.dangling} className="font-medium text-foreground" /> dangling
        </span>
        {running.length > 0 && (
          <span className="ml-auto flex items-center gap-2">
            <span aria-hidden="true" className="size-2 rounded-full bg-status-running" />
            {running.map((p) => (
              <button
                key={p.id}
                type="button"
                className="font-mono underline-offset-2 hover:text-foreground hover:underline"
                onClick={() => {
                  setFollowing(p);
                  setPullOpen(true);
                }}
              >
                pulling {p.ref}
              </button>
            ))}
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
            placeholder="Search tag or id  /"
            aria-label="Search images"
            className="h-7 pl-8 text-xs"
          />
        </div>
        {selection && <SelectButton selection={selection} />}
        <ListKeys selectable={selection !== undefined} className="ml-auto" />
      </div>

      <ResourceTable
        label="Images"
        columns={columns}
        data={data}
        grid={GRID}
        narrow={NARROW}
        getRowId={(i) => i.id}
        selection={selection}
        nameOf={(i) => imageDisplayName(i)}
        bar={selection && <RemoveBar envId={envId} of={IMAGES} selection={selection} rows={data} />}
        groupOf={groupOf}
        groups={GROUPS}
        hrefOf={(i) => `/env/${envId}/images/${i.id.replace(/^sha256:/, "")}`}
        initialSorting={[{ id: "name", desc: false }]}
        empty={
          images.length ? (
            <EmptyState title="Nothing matches" description={`No image name or tag contains “${search.trim()}”.`} action={{ label: "Clear search", onClick: () => setSearch("") }} />
          ) : (
            <EmptyState
              icon={<PackageIcon />}
              title="No images yet"
              description="Images on this host show up here, with the containers that use them and their latest scan. Pull one, or deploy a stack and compose pulls its images for you."
              action={canPull ? { label: "Pull an image", onClick: () => setPullOpen(true) } : undefined}
            />
          )
        }
      />

      <PullDialog envId={envId} open={pullOpen} onOpenChange={setPullOpen} follow={following} />
      <PruneDialog envId={envId} envName={envName} kind="images" open={pruneOpen} onOpenChange={setPruneOpen} />
    </>
  );
}
