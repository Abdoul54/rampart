"use client";

import type { AuditEntryView, AuditOutcome, AuditVerifyResult, EnvironmentView } from "@rampart/shared";
import { Alert, AlertDescription, AlertTitle } from "@rampart/ui/components/alert";
import { Button } from "@rampart/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@rampart/ui/components/dropdown-menu";
import { Input } from "@rampart/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rampart/ui/components/select";
import { Spinner } from "@rampart/ui/components/spinner";
import { ToggleGroup, ToggleGroupItem } from "@rampart/ui/components/toggle-group";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { DownloadIcon, ScrollTextIcon, ShieldCheckIcon, XIcon } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { PageHeader } from "@/components/shell/page-header";
import {
  AUDIT_FILTER_KEYS,
  type AuditUrlFilters,
  actorLabel,
  auditActorsQuery,
  auditKeys,
  auditListQuery,
  BROKEN_REASON,
  exportUrl,
  OUTCOME_LABEL,
  verifyAudit,
} from "@/lib/audit";
import { AUDIT_GRID, AUDIT_NARROW_GRID, AuditEntryRow, AuditHeaderRow } from "./entry-row";
import { AuditEntrySheet } from "./entry-sheet";
import { EmptyState } from "@/components/empty-state";
import { SkeletonRows } from "@rampart/ui/components/skeleton";
import { ErrorText } from "@rampart/ui/components/notice-text";
import { useRowStagger } from "@rampart/ui/hooks/use-row-stagger";

const ANY = "__any__";

export function VerifyBanner({ result, onDismiss }: { result: AuditVerifyResult; onDismiss: () => void }) {
  return (
    <Alert variant={result.ok ? "default" : "destructive"} className="relative">
      <AlertTitle>{result.ok ? "Audit log intact" : "Audit chain broken"}</AlertTitle>
      <AlertDescription>
        {result.ok ? (
          <>
            All {result.rows} entries verify.{" "}
            {result.head && (
              <>
                Chain head: entry #{result.head.seq}, <span className="font-mono">{result.head.hash.slice(0, 16)}…</span>. Note it
                somewhere outside Rampart to detect deleted recent entries later.
              </>
            )}
          </>
        ) : (
          <>
            Broken at entry #{result.brokenAt.seq ?? "?"} (<span className="font-mono">{result.brokenAt.id}</span>):{" "}
            {BROKEN_REASON[result.brokenAt.reason]}. {result.rows} entries before it verify.
          </>
        )}
      </AlertDescription>
      <Button variant="ghost" size="icon-xs" className="absolute top-2 right-2" aria-label="Dismiss" onClick={onDismiss}>
        <XIcon />
      </Button>
    </Alert>
  );
}

export function AuditLog({ environments }: { environments: Pick<EnvironmentView, "id" | "name">[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState<AuditEntryView | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<AuditVerifyResult | null>(null);

  const filters = useMemo<AuditUrlFilters>(() => {
    const f: AuditUrlFilters = {};
    for (const k of AUDIT_FILTER_KEYS) {
      const v = params.get(k);
      if (v) (f as Record<string, string>)[k] = v;
    }
    return f;
  }, [params]);

  // Free-text filters are debounced into the URL. When the URL changes from
  // elsewhere (navigation, "Clear filters"), the inputs follow it.
  const [action, setAction] = useState(filters.action ?? "");
  const [target, setTarget] = useState(filters.target ?? "");
  const [synced, setSynced] = useState({ action: filters.action ?? "", target: filters.target ?? "" });
  if ((filters.action ?? "") !== synced.action || (filters.target ?? "") !== synced.target) {
    setSynced({ action: filters.action ?? "", target: filters.target ?? "" });
    setAction(filters.action ?? "");
    setTarget(filters.target ?? "");
  }

  function setFilter(key: (typeof AUDIT_FILTER_KEYS)[number], value: string | undefined) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }

  useEffect(() => {
    const t = setTimeout(() => {
      if ((filters.action ?? "") !== action) setFilter("action", action.trim() || undefined);
      if ((filters.target ?? "") !== target) setFilter("target", target.trim() || undefined);
    }, 300);
    return () => clearTimeout(t);
  });

  const { data, fetchNextPage, hasNextPage, isFetchingNextPage, isPending, error } = useInfiniteQuery(auditListQuery(filters));
  const { data: actors = [] } = useQuery(auditActorsQuery());
  const entries = data?.pages.flatMap((p) => p.entries) ?? [];
  // Rows stagger in once, when the first page arrives; "Load more" and new entries just appear.
  const stagger = useRowStagger(!isPending);
  const hasFilters = Object.keys(filters).length > 0;

  async function runVerify() {
    setVerifying(true);
    try {
      setVerifyResult(await verifyAudit());
      void queryClient.invalidateQueries({ queryKey: auditKeys.all });
    } finally {
      setVerifying(false);
    }
  }

  const actorItems = [
    { value: ANY, label: "Any actor" },
    ...actors.map((a) => ({
      value: a.actor.kind === "user" ? a.actor.id : a.actor.kind,
      label: a.actor.kind === "cli" ? "cli" : actorLabel(a.actor),
    })),
  ];
  const envItems = [{ value: ANY, label: "Any environment" }, ...environments.map((e) => ({ value: e.id, label: e.name }))];

  return (
    <>
      <PageHeader title="Audit log">
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="secondary" size="sm" />}>
            <DownloadIcon data-icon="inline-start" />
            Export
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuGroup>
              <DropdownMenuItem render={<a href={exportUrl(filters, "csv")} download />}>CSV</DropdownMenuItem>
              <DropdownMenuItem render={<a href={exportUrl(filters, "json")} download />}>JSON</DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button variant="secondary" size="sm" onClick={() => void runVerify()} disabled={verifying}>
          {verifying ? <Spinner data-icon="inline-start" /> : <ShieldCheckIcon data-icon="inline-start" />}
          Verify integrity
        </Button>
      </PageHeader>

      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        <Select items={actorItems} value={filters.actor ?? ANY} onValueChange={(v) => setFilter("actor", v === ANY ? undefined : String(v))}>
          <SelectTrigger size="sm" className="w-40" aria-label="Actor">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {actorItems.map((i) => (
              <SelectItem key={i.value} value={i.value}>
                {i.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          value={action}
          onChange={(e) => setAction(e.target.value)}
          placeholder="Action prefix, e.g. containers."
          aria-label="Action prefix"
          className="h-7 w-52 font-mono text-xs"
        />
        <Input
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          placeholder="Target id"
          aria-label="Target"
          className="h-7 w-40 font-mono text-xs"
        />
        <Select items={envItems} value={filters.env ?? ANY} onValueChange={(v) => setFilter("env", v === ANY ? undefined : String(v))}>
          <SelectTrigger size="sm" className="w-40" aria-label="Environment">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {envItems.map((i) => (
              <SelectItem key={i.value} value={i.value}>
                {i.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <ToggleGroup
          value={[filters.outcome ?? "all"]}
          onValueChange={(v: string[]) => v[0] && setFilter("outcome", v[0] === "all" ? undefined : (v[0] as AuditOutcome))}
          variant="outline"
          size="sm"
          aria-label="Outcome"
        >
          <ToggleGroupItem value="all">All</ToggleGroupItem>
          {(["success", "denied", "error"] as const).map((o) => (
            <ToggleGroupItem key={o} value={o}>
              {OUTCOME_LABEL[o]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <div className="flex items-center gap-1 text-xs text-muted-foreground">
          <Input type="date" value={filters.from ?? ""} onChange={(e) => setFilter("from", e.target.value || undefined)} aria-label="From date" className="h-7 w-34 text-xs" />
          –
          <Input type="date" value={filters.to ?? ""} onChange={(e) => setFilter("to", e.target.value || undefined)} aria-label="To date" className="h-7 w-34 text-xs" />
        </div>
        {filters.targetName && (
          <span className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs text-muted-foreground">
            also earlier containers named <span className="font-mono text-foreground">{filters.targetName}</span>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Stop matching by name"
              onClick={() => {
                const next = new URLSearchParams(params);
                next.delete("targetName");
                next.delete("targetType");
                router.replace(`${pathname}?${next}`, { scroll: false });
              }}
            >
              <XIcon />
            </Button>
          </span>
        )}
        {hasFilters && (
          <Button variant="ghost" size="sm" onClick={() => router.replace(pathname, { scroll: false })}>
            Clear filters
          </Button>
        )}
      </div>

      {verifyResult && (
        <div className="border-b border-border px-4 py-3">
          <VerifyBanner result={verifyResult} onDismiss={() => setVerifyResult(null)} />
        </div>
      )}

      <div className="flex-1 overflow-auto" role="grid" aria-label="Audit log">
        <div className="min-w-fit">
        <AuditHeaderRow />
        {isPending && <SkeletonRows label="Loading the audit log" rows={8} columns={6} gridClassName={`${AUDIT_GRID} ${AUDIT_NARROW_GRID}`} narrowColumns={3} />}
        {error && <ErrorText className="px-4 py-6 text-sm">Couldn&apos;t load the audit log.</ErrorText>}
        {!isPending &&
          !error &&
          entries.length === 0 &&
          (hasFilters ? (
            <EmptyState
              title="No entries match"
              description="Nothing recorded matches these filters. The log keeps everything, so widen the dates or drop a filter."
              action={{ label: "Clear filters", onClick: () => router.replace(pathname, { scroll: false }) }}
            />
          ) : (
            <EmptyState
              icon={<ScrollTextIcon />}
              title="Nothing recorded yet"
              description="Every change anyone makes (sign-ins, deploys, stops, accepted risks, setting changes) is recorded here, append-only and hash-chained, so it can't be quietly edited."
            />
          ))}
        {entries.map((e, i) => (
          <AuditEntryRow key={e.id} entry={e} onOpen={setOpen} active={open?.id === e.id} enter={stagger(i)} />
        ))}
        </div>
        {hasNextPage && (
          <div className="flex justify-center py-3">
            <Button variant="ghost" size="sm" onClick={() => void fetchNextPage()} disabled={isFetchingNextPage}>
              {isFetchingNextPage && <Spinner data-icon="inline-start" />}
              Load more
            </Button>
          </div>
        )}
      </div>

      <AuditEntrySheet entry={open} onClose={() => setOpen(null)} />
    </>
  );
}
