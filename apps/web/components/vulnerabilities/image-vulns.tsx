"use client";

import {
  type ScanView,
  VULN_SEVERITIES,
  type VulnerabilityView,
  type VulnSeverity,
} from "@rampart/shared";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@rampart/ui/components/empty";
import { Input } from "@rampart/ui/components/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@rampart/ui/components/select";
import {
  Tabs,
  TabsContent,
  TabsTrigger,
} from "@rampart/ui/components/tabs";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@rampart/ui/components/toggle-group";
import { cn } from "@rampart/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { useTable, type SortingState } from "@tanstack/react-table";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { useTouchSized } from "@/lib/use-narrow";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { DetailHeader, GoneNotice } from "@/components/resources/detail-parts";
import {
  CURSOR_ROW,
  isControl,
  isTypingTarget,
  type NarrowColumns,
  narrowHidden,
  resourceColumns,
  resourceFeatures,
} from "@/components/resources/resource-table";
import { useCan } from "@/lib/permissions";
import {
  imageCvesQuery,
  imageRouteId,
  imageScanQuery,
  imageSecretsQuery,
  SCAN_STATUS_LABEL,
  TRIGGER_LABEL,
  VULN_SEVERITY_LABEL,
  type VulnFilters,
} from "@/lib/vulnerabilities";
import { isGone } from "@/lib/resources";
import { count } from "@/lib/words";
import { AdvisoryLink, CveSheet } from "./cve-sheet";
import {
  ScanNowButton,
  ScanStatusLabel,
  VulnCountsText,
  VulnSeverityLabel,
} from "./parts";
import { SkeletonRows } from "@rampart/ui/components/skeleton";
import { ErrorText, WarningText } from "@rampart/ui/components/notice-text";
import { EmptyState } from "@/components/empty-state";
import { ScannerDbNotice } from "./db-notice";
import { DetailTabsList } from "@/components/detail-tabs";

const TABS = ["cves", "secrets", "history"] as const;
type Tab = (typeof TABS)[number];
const ANY = "__any";
const sevRank = (s: VulnSeverity) => VULN_SEVERITIES.indexOf(s);

const col = resourceColumns<VulnerabilityView>();
const columns = col.columns([
  col.accessor("cveId", {
    header: "Vulnerability",
    sortFn: "alphanumeric",
    cell: (info) => (
      <AdvisoryLink id={info.getValue()} url={info.row.original.advisoryUrl} />
    ),
  }),
  col.accessor((v) => sevRank(v.severity), {
    id: "severity",
    header: "Severity",
    sortFn: "basic",
    cell: (info) => <VulnSeverityLabel severity={info.row.original.severity} />,
  }),
  col.accessor("pkgName", {
    header: "Package",
    sortFn: "alphanumeric",
    cell: (info) => (
      <span
        className="truncate font-mono text-xs text-foreground"
        title={info.row.original.pkgPath ?? info.row.original.target}
      >
        {info.getValue()}
      </span>
    ),
  }),
  col.accessor((v) => v.fixedVersion ?? "", {
    id: "versions",
    header: "Installed → fixed",
    sortFn: "alphanumeric",
    cell: (info) => {
      const v = info.row.original;
      return (
        <span className="flex min-w-0 items-center gap-1.5 font-mono text-xs">
          <span className="truncate text-muted-foreground">
            {v.installedVersion || "—"}
          </span>
          <span className="text-muted-foreground">→</span>
          {v.fixedVersion ? (
            <span className="truncate text-foreground">{v.fixedVersion}</span>
          ) : (
            <span className="font-sans text-muted-foreground">no fix</span>
          )}
        </span>
      );
    },
  }),
  col.accessor((v) => v.title ?? "", {
    id: "title",
    header: "Title",
    sortFn: "alphanumeric",
    cell: (info) => {
      const v = info.row.original;
      return (
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-foreground">
            {v.title ?? <span className="text-muted-foreground">No title</span>}
          </span>
          {v.acceptance && (
            <span className="shrink-0 text-xs text-muted-foreground">
              · accepted
            </span>
          )}
        </span>
      );
    },
  }),
]);
const GRID =
  "grid-cols-[minmax(9rem,1fr)_5.5rem_minmax(7rem,1fr)_minmax(10rem,1.2fr)_minmax(12rem,2fr)]";
/** Phone (below md): the CVE, its severity and the package; the sheet has the rest. */
const NARROW: NarrowColumns = {
  keep: ["cveId", "severity", "pkgName"],
  grid: "max-md:grid-cols-[minmax(0,1.1fr)_4.5rem_minmax(0,1fr)]",
};

/** Thousands of rows stay smooth: only the visible 40px rows are rendered. */
function CveTable({
  data,
  onOpen,
}: {
  data: VulnerabilityView[];
  onOpen: (v: VulnerabilityView) => void;
}) {
  const [sorting, setSorting] = useState<SortingState>([
    { id: "severity", desc: false },
  ]);
  const [cursor, setCursor] = useState({ index: 0, mouse: false });
  const table = useTable({
    features: resourceFeatures,
    columns,
    data,
    getRowId: (v) => v.id,
    state: { sorting },
    onSortingChange: setSorting,
  });
  const rows = table.getRowModel().rows;
  const active = Math.min(cursor.index, Math.max(rows.length - 1, 0));
  const parentRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<number, HTMLDivElement>());
  // Rows are 44px when touch-sized, 40px otherwise.
  const touch = useTouchSized();
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => (touch ? 44 : 40),
    overscan: 12,
    // The cursor's row is always there, however far the list is scrolled: it holds the focus.
    rangeExtractor: (range) => [...new Set([...defaultRangeExtractor(range), active])].filter((i) => i < range.count).sort((a, b) => a - b),
  });
  useEffect(() => virtualizer.measure(), [touch, virtualizer]);

  // j/k move the focus itself, once the row they lead to is drawn.
  const wanted = useRef(false);
  useEffect(() => {
    if (!wanted.current) return;
    wanted.current = false;
    rowRefs.current.get(active)?.focus({ preventScroll: true });
  }, [active, cursor]);
  function moveTo(index: number) {
    wanted.current = true;
    setCursor({ index, mouse: false });
    virtualizer.scrollToIndex(index);
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (isTypingTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "j" || event.key === "ArrowDown") {
      event.preventDefault();
      moveTo(Math.min(active + 1, rows.length - 1));
    } else if (event.key === "k" || event.key === "ArrowUp") {
      event.preventDefault();
      moveTo(Math.max(active - 1, 0));
    } else if (event.key === "Enter" && rows[active] && !isControl(event.target)) {
      event.preventDefault();
      onOpen(rows[active].original);
    }
  }

  return (
    <div
      ref={parentRef}
      className="min-h-0 flex-1 overflow-auto outline-none"
      role="grid"
      aria-label="Vulnerabilities"
      aria-rowcount={rows.length}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div
        role="row"
        className={cn(
          "sticky top-0 z-10 grid h-8 touch:h-11 items-center gap-3 border-b border-border material-bar px-4 text-xs text-muted-foreground",
          GRID,
          NARROW.grid,
        )}
      >
        {table.getHeaderGroups()[0]?.headers.map((header) => {
          const dir = header.column.getIsSorted();
          return (
            <div
              key={header.id}
              role="columnheader"
              className={narrowHidden(NARROW, header.column.id)}
              aria-sort={
                dir === "asc"
                  ? "ascending"
                  : dir === "desc"
                    ? "descending"
                    : undefined
              }
            >
              <button
                type="button"
                onClick={header.column.getToggleSortingHandler()}
                className="inline-flex items-center gap-1 hover:text-foreground"
              >
                <table.FlexRender header={header} />
                {dir === "asc" && <ArrowUpIcon className="size-3" />}
                {dir === "desc" && <ArrowDownIcon className="size-3" />}
              </button>
            </div>
          );
        })}
      </div>
      <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => {
          const row = rows[item.index];
          if (!row) return null;
          return (
            <div
              key={row.id}
              ref={(el) => {
                if (el) rowRefs.current.set(item.index, el);
                else rowRefs.current.delete(item.index);
              }}
              role="row"
              aria-rowindex={item.index + 1}
              data-cursor={item.index === active ? "" : undefined}
              tabIndex={item.index === active ? 0 : -1}
              onFocus={(e) => {
                const mouse = !e.target.matches(":focus-visible");
                if (item.index !== active || cursor.mouse !== mouse) setCursor({ index: item.index, mouse });
              }}
              onClick={() => onOpen(row.original)}
              onMouseMove={() => {
                if (item.index === active && cursor.mouse) return;
                if (item.index !== active && document.activeElement === rowRefs.current.get(active)) parentRef.current?.focus({ preventScroll: true });
                setCursor({ index: item.index, mouse: true });
              }}
              className={cn(
                "absolute inset-x-0 grid h-10 touch:h-11 cursor-pointer items-center gap-3 border-b border-row-divider px-4 text-sm",
                GRID,
                NARROW.grid,
                "hover:bg-group-header/60",
                item.index === active && !cursor.mouse ? CURSOR_ROW : "outline-none",
              )}
              style={{ transform: `translateY(${item.start}px)` }}
            >
              {row.getAllCells().map((cell) => (
                <div
                  key={cell.id}
                  role="gridcell"
                  className={cn("flex min-w-0 items-center", narrowHidden(NARROW, cell.column.id))}
                >
                  <table.FlexRender cell={cell} />
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const ACCEPTED_ITEMS = [
  { value: "false", label: "Hide accepted" },
  { value: ANY, label: "Include accepted" },
  { value: "true", label: "Only accepted" },
];

function CvesTab({ envId, imageId }: { envId: string; imageId: string }) {
  const canScan = useCan("scans:run", envId);
  const params = useSearchParams();
  // ⌘K "jump to a CVE" lands here with ?cve=CVE-…: open its panel once the rows load.
  const [open, setOpen] = useState<{ id: string } | { cveId: string } | null>(
    () => {
      const cve = params.get("cve");
      return cve ? { cveId: cve.toUpperCase() } : null;
    },
  );
  const [severity, setSeverity] = useState<VulnSeverity[]>([]);
  const [fixable, setFixable] = useState(false);
  const [accepted, setAccepted] = useState<string>(ANY);
  const [pkg, setPkg] = useState("");
  const deferredPkg = useDeferredValue(pkg.trim());
  const filters: VulnFilters = {
    ...(severity.length ? { severity } : {}),
    ...(fixable ? { fixable: true } : {}),
    ...(accepted !== ANY ? { accepted: accepted === "true" } : {}),
    ...(deferredPkg ? { pkg: deferredPkg } : {}),
  };
  const { data, isPending, error } = useQuery(
    imageCvesQuery(envId, imageId, filters),
  );
  const filtered =
    severity.length > 0 || fixable || accepted !== ANY || Boolean(deferredPkg);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        <ToggleGroup
          multiple
          value={severity}
          onValueChange={(v: string[]) => setSeverity(v as VulnSeverity[])}
          variant="outline"
          size="sm"
          aria-label="Severity"
        >
          {VULN_SEVERITIES.map((s) => (
            <ToggleGroupItem key={s} value={s}>
              {VULN_SEVERITY_LABEL[s]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <ToggleGroup
          value={fixable ? ["fixable"] : []}
          onValueChange={(v: string[]) => setFixable(v.includes("fixable"))}
          variant="outline"
          size="sm"
          aria-label="Fix available"
        >
          <ToggleGroupItem value="fixable">Fix available</ToggleGroupItem>
        </ToggleGroup>
        <Select
          items={ACCEPTED_ITEMS}
          value={accepted}
          onValueChange={(v) => setAccepted(String(v))}
        >
          <SelectTrigger size="sm" className="w-40" aria-label="Accepted">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ACCEPTED_ITEMS.map((i) => (
              <SelectItem key={i.value} value={i.value}>
                {i.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          value={pkg}
          onChange={(e) => setPkg(e.target.value)}
          placeholder="Package"
          aria-label="Filter by package"
          className="h-7 w-44 font-mono text-xs"
          maxLength={200}
        />
        {data && (
          <span className="ml-auto text-xs text-muted-foreground tabular-nums">
            {data.vulnerabilities.length}{" "}
            {data.vulnerabilities.length === 1 ? "row" : "rows"}
          </span>
        )}
      </div>
      {isPending ? (
        <SkeletonRows label="Loading this image's vulnerabilities" rows={8} columns={5} />
      ) : error ? (
        <ErrorText className="px-4 py-6 text-sm">
          Couldn&apos;t load vulnerabilities.
        </ErrorText>
      ) : !data.scan ? (
        <EmptyState
          title="Not scanned yet"
          description="Trivy checks this image's OS packages and libraries against known vulnerabilities (CVEs). Images are scanned on their own when they're pulled or first seen; this one hasn't been yet. A scan usually takes under a minute."
        >
          {canScan && <ScanNowButton envId={envId} imageId={imageId} label="Scan now" />}
        </EmptyState>
      ) : data.vulnerabilities.length === 0 ? (
        <Empty className="py-16">
          <EmptyHeader>
            <EmptyTitle>
              {filtered ? "Nothing matches" : "No known vulnerabilities"}
            </EmptyTitle>
            <EmptyDescription>
              {filtered
                ? "Try other filters."
                : "Trivy found no vulnerable packages in this image."}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <CveTable
          data={data.vulnerabilities}
          onOpen={(v) => setOpen({ id: v.id })}
        />
      )}
      {/* Looked up from live data so the panel reflects an accept or revoke right away. */}
      <CveSheet
        envId={envId}
        imageId={imageId}
        vuln={
          (open &&
            data?.vulnerabilities.find((v) =>
              "id" in open ? v.id === open.id : v.cveId === open.cveId,
            )) ||
          null
        }
        repositories={data?.repositories ?? []}
        onClose={() => setOpen(null)}
      />
    </div>
  );
}

function SecretsTab({ envId, imageId }: { envId: string; imageId: string }) {
  const { data, isPending } = useQuery(imageSecretsQuery(envId, imageId));
  return (
    <div className="flex-1 overflow-y-auto">
      <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground">
        Where a secret was found and which rule matched. Rampart never stores
        or shows the matched text: open the file in the image to see it, then
        rotate the secret and rebuild without it.
      </p>
      {isPending ? (
        <SkeletonRows label="Loading secrets found in this image" rows={3} columns={3} />
      ) : !data?.length ? (
        <Empty className="py-16">
          <EmptyHeader>
            <EmptyTitle>No secrets found</EmptyTitle>
            <EmptyDescription>
              Trivy&apos;s secret rules matched nothing in this image&apos;s
              files.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ul aria-label="Secrets">
          {data.map((s) => (
            <li
              key={s.id}
              className="grid h-10 touch:h-11 grid-cols-[5.5rem_minmax(0,2fr)_minmax(0,1.5fr)_8rem_7rem] items-center gap-3 border-b border-row-divider px-4 text-sm"
            >
              <VulnSeverityLabel severity={s.severity} />
              <span
                className="truncate font-mono text-xs text-foreground"
                title={s.path}
              >
                {s.path}
              </span>
              <span className="truncate text-foreground">{s.title}</span>
              <span className="truncate font-mono text-xs text-muted-foreground">
                {s.ruleId}
              </span>
              <span
                className="truncate font-mono text-xs text-muted-foreground"
                title={s.layer ?? undefined}
              >
                {s.layer ? `layer ${s.layer.slice(7, 19)}` : "—"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function HistoryTab({ history }: { history: ScanView[] }) {
  if (!history.length)
    return (
      <p className="px-4 py-6 text-sm text-muted-foreground">No scans yet: each scan of this image is listed here, with what it found.</p>
    );
  return (
    <div className="flex-1 overflow-y-auto">
      <ul aria-label="Scan history">
        {history.map((s) => {
          const ms =
            s.startedAt && s.finishedAt
              ? Date.parse(s.finishedAt) - Date.parse(s.startedAt)
              : null;
          return (
            <li
              key={s.id}
              className="grid min-h-10 grid-cols-[7rem_6.5rem_minmax(0,1fr)_minmax(0,2fr)_7rem] items-center gap-3 border-b border-row-divider px-4 py-1.5 text-sm"
            >
              <span className="text-xs text-muted-foreground">
                <RelativeTime iso={s.finishedAt ?? s.startedAt ?? s.queuedAt} />
              </span>
              <ScanStatusLabel status={s.status} />
              <span className="truncate text-xs text-muted-foreground">
                {TRIGGER_LABEL[s.trigger]}
                {s.requestedBy && ` by ${s.requestedBy.name}`}
              </span>
              <span className="min-w-0 text-xs">
                {s.status === "failed" ? (
                  <ErrorText as="span" className="break-words">
                    {s.error}
                  </ErrorText>
                ) : s.summary ? (
                  <VulnCountsText counts={s.summary.counts} />
                ) : (
                  <span className="text-muted-foreground">
                    {SCAN_STATUS_LABEL[s.status]}
                  </span>
                )}
              </span>
              <span
                className="truncate text-right text-xs text-muted-foreground"
                title={
                  s.dbUpdatedAt
                    ? `Vulnerability DB of ${new Date(s.dbUpdatedAt).toLocaleString()}`
                    : undefined
                }
              >
                {ms !== null ? `${(ms / 1000).toFixed(1)} s` : ""}
                {s.scannerVersion && ` · v${s.scannerVersion}`}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function ImageVulnsView({
  envId,
  imageId,
}: {
  envId: string;
  imageId: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const canScan = useCan("scans:run", envId);
  const {
    data: image,
    error,
    isPending,
  } = useQuery(imageScanQuery(envId, imageId));
  const tab: Tab = TABS.find((t) => t === params.get("tab")) ?? "cves";
  const back = `/env/${envId}/vulnerabilities`;
  const name = image?.tags[0] ?? `<none> ${imageId.slice(7, 19)}`;
  const summary = image?.latest?.summary;
  const fixable = useMemo(
    () =>
      summary ? Object.values(summary.fixable).reduce((a, b) => a + b, 0) : 0,
    [summary],
  );

  function selectTab(next: Tab) {
    const q = new URLSearchParams(params);
    if (next === "cves") q.delete("tab");
    else q.set("tab", next);
    const qs = q.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }

  if (isGone(error))
    return (
      <GoneNotice
        what="image"
        name={imageId.slice(7, 19)}
        backHref={back}
        back="vulnerabilities"
      />
    );
  if (isPending || !image) {
    return (
      <>
        <DetailHeader
          back="Vulnerabilities"
          backHref={back}
          title={imageId.slice(7, 19)}
        />
        <SkeletonRows label="Loading the image and its latest scan" rows={6} columns={3} />
      </>
    );
  }

  return (
    <>
      <DetailHeader back="Vulnerabilities" backHref={back} title={name}>
        <Link
          href={`/env/${envId}/images/${imageRouteId(imageId)}`}
          className="text-xs text-muted-foreground hover:text-foreground"
        >
          Image details
        </Link>
        {canScan && (
          <ScanNowButton
            envId={envId}
            imageId={imageId}
            label={image.latest ? "Rescan" : "Scan now"}
          />
        )}
      </DetailHeader>

      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-5 gap-y-1 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
        {image.active ? (
          <ScanStatusLabel status={image.active.status} />
        ) : image.status === "failed" ? (
          <ScanStatusLabel status="failed" />
        ) : null}
        {image.counts ? (
          <VulnCountsText counts={image.counts} />
        ) : (
          <span>Not scanned</span>
        )}
        {image.latest && (
          <>
            <span>
              <span className="font-medium text-foreground tabular-nums">
                {fixable}
              </span>{" "}
              with a fix
            </span>
            {image.accepted > 0 && (
              <span>
                <span className="font-medium text-foreground tabular-nums">
                  {image.accepted}
                </span>{" "}
                accepted
              </span>
            )}
            {summary && summary.secrets > 0 && (
              <WarningText as="span">{count(summary.secrets, "secret")}</WarningText>
            )}
            {summary?.os && (
              <span className="font-mono">
                {summary.os}
                {summary.eosl && (
                  <WarningText as="span" className="ml-2 font-sans">
                    end of life
                  </WarningText>
                )}
              </span>
            )}
            <span>
              scanned <RelativeTime iso={image.latest.finishedAt} />
            </span>
            {image.latest.dbUpdatedAt && (
              <span>
                DB of {new Date(image.latest.dbUpdatedAt).toLocaleDateString()}
              </span>
            )}
          </>
        )}
        <span className="ml-auto">
          {image.containers.length === 0 ? (
            "Not used by any container"
          ) : (
            <>
              Used by{" "}
              {image.containers.slice(0, 3).map((c, i) => (
                <span key={c.id}>
                  {i > 0 && ", "}
                  <Link
                    href={`/env/${envId}/containers/${c.id}`}
                    className="font-mono text-foreground hover:underline"
                  >
                    {c.name}
                  </Link>
                </span>
              ))}
              {image.containers.length > 3 &&
                ` +${image.containers.length - 3}`}
            </>
          )}
        </span>
      </div>
      <ScannerDbNotice />
      {image.status === "failed" && image.history[0]?.error && (
        <ErrorText className="border-b border-border px-4 py-2 text-xs">
          Last scan failed: {image.history[0].error}
        </ErrorText>
      )}

      <Tabs
        value={tab}
        onValueChange={(v) => selectTab(v as Tab)}
        className="min-h-0 flex-1 gap-0"
      >
        <DetailTabsList value={tab} className="border-row-divider">
          <TabsTrigger value="cves" className="flex-none">
            Vulnerabilities
          </TabsTrigger>
          <TabsTrigger value="secrets" className="flex-none">
            Secrets{summary ? ` (${summary.secrets})` : ""}
          </TabsTrigger>
          <TabsTrigger value="history" className="flex-none">
            History
          </TabsTrigger>
        </DetailTabsList>
        <TabsContent value="cves" className="flex min-h-0 flex-1 flex-col">
          <CvesTab envId={envId} imageId={imageId} />
        </TabsContent>
        <TabsContent value="secrets" className="flex min-h-0 flex-1 flex-col">
          <SecretsTab envId={envId} imageId={imageId} />
        </TabsContent>
        <TabsContent value="history" className="flex min-h-0 flex-1 flex-col">
          <HistoryTab history={image.history} />
        </TabsContent>
      </Tabs>
    </>
  );
}
