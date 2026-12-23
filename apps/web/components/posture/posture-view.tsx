"use client";

import { RULES } from "@rampart/policy";
import { FINDING_SEVERITIES, FINDING_STATUSES, type Finding, type FindingSeverity, type FindingStatus } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rampart/ui/components/select";
import { Spinner } from "@rampart/ui/components/spinner";
import { toast } from "@rampart/ui/components/toast";
import { ToggleGroup, ToggleGroupItem } from "@rampart/ui/components/toggle-group";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCwIcon, ShieldIcon } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMemo, useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { type NarrowColumns, resourceColumns, ResourceTable, RowLink } from "@/components/resources/resource-table";
import { PageHeader } from "@/components/shell/page-header";
import { ApiRequestError } from "@/lib/api/errors";
import { findingHref, type FindingFilters, findingsQuery, postureApi, postureKeys, postureQuery, SEVERITY_LABEL, STATUS_LABEL } from "@/lib/posture";
import { useRecordPostureVisit } from "@/components/dashboard/checklist";
import { EnvironmentPolicyControl } from "@/components/policies/environment-policy";
import { FindingSheet } from "./finding-sheet";
import { CountsText, GradeBadge, HowCalculated, ScoreBar, SeverityLabel, StatusLabel } from "./parts";
import { EmptyState } from "@/components/empty-state";
import { SkeletonRows } from "@rampart/ui/components/skeleton";
import { StripSkeleton } from "@/components/strip-skeleton";
import { RollingNumber } from "@rampart/ui/components/rolling-number";
import { ErrorText, WarningText } from "@rampart/ui/components/notice-text";
import { useCan } from "@/lib/permissions";
import { useSelection } from "@/lib/selection";
import { reportError } from "@/lib/report-error";
import { sentence } from "@/lib/words";
import { SelectButton } from "@/components/bulk/bar";
import { AcceptBar } from "./accept-bar";

const ANY = "__any";
const GROUPS = FINDING_SEVERITIES.map((s) => SEVERITY_LABEL[s]);
const groupOf = (f: Finding) => SEVERITY_LABEL[f.severity];

const col = resourceColumns<Finding>();
const columns = col.columns([
  col.accessor("ruleId", {
    header: "Rule",
    sortFn: "alphanumeric",
    cell: (info) => {
      const f = info.row.original;
      return (
        <span className="flex min-w-0 items-center gap-2">
          <SeverityLabel severity={f.severity} className="sr-only" />
          <span className="shrink-0 font-mono text-xs text-muted-foreground max-md:hidden">{f.ruleId}</span>
          <RowLink className="text-foreground">{f.title}</RowLink>
          {f.violatesPolicy && <span className="shrink-0 max-md:hidden text-xs text-foreground" title="Flagged: running containers are never stopped">· blocks under {f.violatesPolicy}</span>}
          {f.exception && <span className="shrink-0 max-md:hidden text-xs text-muted-foreground">· {f.exempt ? "exempt: verified documented exception" : "documented exception"}</span>}
          {f.awaitingScan && <span className="shrink-0 max-md:hidden text-xs text-muted-foreground" title="The container now runs an image that isn't scanned yet: this finding keeps its status until the scan finishes">· awaiting scan</span>}
        </span>
      );
    },
  }),
  col.accessor("subject", {
    header: "Subject",
    sortFn: "alphanumeric",
    cell: (info) => <span className="truncate font-mono text-xs text-muted-foreground">{info.getValue()}</span>,
  }),
  col.accessor("statusChangedAt", {
    header: "Since",
    sortFn: "alphanumeric",
    cell: (info) => (
      <span className="text-xs text-muted-foreground">
        <RelativeTime iso={info.getValue()} />
      </span>
    ),
  }),
  col.accessor("status", {
    header: "Status",
    sortFn: "alphanumeric",
    cell: (info) => <StatusLabel status={info.getValue()} until={info.row.original.acceptedUntil} />,
  }),
]);

const GRID = "grid-cols-[minmax(14rem,2fr)_minmax(10rem,1fr)_6rem_9rem]";
/** Phone (below md): what tells rows apart; the detail has the rest. */
const NARROW: NarrowColumns = { keep: ["ruleId", "subject"], grid: "max-md:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]" };

const STATUS_ITEMS = [
  { value: "open", label: "Open" },
  { value: "open,accepted", label: "Open + accepted" },
  ...FINDING_STATUSES.filter((s) => s !== "open").map((s) => ({ value: s, label: STATUS_LABEL[s] })),
  { value: ANY, label: "Any status" },
];
const RULE_ITEMS = [{ value: ANY, label: "Any rule" }, ...RULES.map((r) => ({ value: r.id, label: `${r.id} ${r.title}` }))];

function parseFilters(params: URLSearchParams): FindingFilters {
  const severity = (params.get("severity") ?? "").split(",").filter((s): s is FindingSeverity => (FINDING_SEVERITIES as readonly string[]).includes(s));
  const statusParam = params.get("status");
  const status =
    statusParam === "any"
      ? []
      : (statusParam ?? "open").split(",").filter((s): s is FindingStatus => (FINDING_STATUSES as readonly string[]).includes(s));
  return {
    severity: severity.length ? severity : undefined,
    status: status.length ? status : undefined,
    rule: params.get("rule") ?? undefined,
    stack: params.get("stack") ?? undefined,
  };
}

export function PostureView({ envId }: { envId: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const queryClient = useQueryClient();
  const canCreateStack = useCan("stacks:manage", envId);
  const canAccept = useCan("posture:accept", envId);
  const picked = useSelection();
  const selection = canAccept ? picked : undefined;
  // "Review the posture" on the first-run checklist.
  useRecordPostureVisit();
  const filters = useMemo(() => parseFilters(new URLSearchParams(params)), [params]);
  const openId = params.get("finding");
  const { data: summary } = useQuery(postureQuery(envId));
  // A filter change keeps the rows on screen until the new ones arrive: no
  // skeleton flash, and the list doesn't stagger in again.
  const { data, isPending, error } = useQuery({ ...findingsQuery(envId, filters), placeholderData: keepPreviousData });
  const [evaluating, setEvaluating] = useState(false);

  function setParam(key: string, value: string | undefined) {
    const next = new URLSearchParams(params);
    if (value === undefined) next.delete(key);
    else next.set(key, value);
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }

  async function evaluate() {
    setEvaluating(true);
    try {
      await postureApi.evaluate(envId);
      void queryClient.invalidateQueries({ queryKey: postureKeys.all(envId) });
      toast.add({ type: "success", title: "Posture re-evaluated", description: "Findings are up to date." });
    } catch (e) {
      reportError("Couldn't re-evaluate", e, e instanceof ApiRequestError && e.status === 429 ? "Already evaluated in the last 10 seconds." : undefined);
    } finally {
      setEvaluating(false);
    }
  }

  const stacks = useMemo(() => [...new Set((summary?.subjects ?? []).flatMap((s) => (s.project ? [s.project] : [])))].sort(), [summary]);
  const stackItems = [{ value: ANY, label: "Any stack" }, ...stacks.map((s) => ({ value: s, label: s }))];
  const statusValue = params.get("status") === "any" ? ANY : (filters.status ?? ["open"]).join(",");
  const statusItems = STATUS_ITEMS.some((i) => i.value === statusValue) ? STATUS_ITEMS : [...STATUS_ITEMS, { value: statusValue, label: statusValue }];
  const hasFilters = Boolean(filters.severity || filters.rule || filters.stack || params.get("status"));
  const findings = data?.findings ?? [];

  return (
    <>
      <PageHeader title="Posture">
        <EnvironmentPolicyControl envId={envId} />
        {summary?.evaluatedAt && (
          <span className="text-xs text-muted-foreground">
            evaluated <RelativeTime iso={summary.evaluatedAt} />
          </span>
        )}
        <Button variant="secondary" size="sm" onClick={() => void evaluate()} disabled={evaluating || summary?.evaluating}>
          {evaluating || summary?.evaluating ? <Spinner data-icon="inline-start" /> : <RefreshCwIcon data-icon="inline-start" />}
          Re-evaluate
        </Button>
      </PageHeader>

      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-5 gap-y-1 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
        {summary ? (
          <>
            <span className="flex items-center gap-2">
              <span>Score</span>
              <RollingNumber value={summary.score} className="font-mono text-sm font-medium text-foreground" />
              <GradeBadge grade={summary.grade} />
              <ScoreBar score={summary.score} className="w-28" />
            </span>
            <CountsText counts={summary.counts} rolling />
            {(summary.policy.mode === "block" || summary.policyViolations > 0) && (
              <span title="Open findings the environment's or their stack's block policy would stop on deploy. Flagged only: nothing is stopped.">
                <RollingNumber value={summary.policyViolations} className="font-medium text-foreground" /> violate the policy
              </span>
            )}
            <span>
              <RollingNumber value={summary.statusCounts.accepted} className="font-medium text-foreground" /> accepted
            </span>
            <span>
              <RollingNumber value={summary.statusCounts.fixed} className="font-medium text-foreground" /> fixed
            </span>
            <span>
              <RollingNumber value={summary.statusCounts.removed} className="font-medium text-foreground" /> removed
            </span>
            {summary.cappedByCritical && <span>Grade capped at {summary.grade} while a critical finding is open</span>}
            <span className="ml-auto">
              <HowCalculated summary={summary} />
            </span>
          </>
        ) : (
          <StripSkeleton label="Loading the posture score" />
        )}
      </div>

      {summary?.error && (
        <WarningText className="border-b border-border px-4 py-2 text-xs">Last evaluation failed: {sentence(summary.error)} Findings below are from the previous run.</WarningText>
      )}
      {summary && !summary.evaluatedAt && !summary.error && (
        <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground">Not evaluated yet: the first run starts a few seconds after the API.</p>
      )}

      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        <ToggleGroup
          multiple
          value={filters.severity ?? []}
          onValueChange={(v: string[]) => setParam("severity", v.length ? v.join(",") : undefined)}
          variant="outline"
          size="sm"
          aria-label="Severity"
        >
          {FINDING_SEVERITIES.map((s) => (
            <ToggleGroupItem key={s} value={s}>
              {SEVERITY_LABEL[s]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <Select
          items={statusItems}
          value={statusValue}
          onValueChange={(v) => setParam("status", v === ANY ? "any" : v === "open" ? undefined : String(v))}
        >
          <SelectTrigger size="sm" className="w-40" aria-label="Status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {statusItems.map((i) => (
              <SelectItem key={i.value} value={i.value}>
                {i.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select items={RULE_ITEMS} value={filters.rule ?? ANY} onValueChange={(v) => setParam("rule", v === ANY ? undefined : String(v))}>
          <SelectTrigger size="sm" className="w-64" aria-label="Rule">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {RULE_ITEMS.map((i) => (
              <SelectItem key={i.value} value={i.value}>
                {i.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select items={stackItems} value={filters.stack ?? ANY} onValueChange={(v) => setParam("stack", v === ANY ? undefined : String(v))}>
          <SelectTrigger size="sm" className="w-44" aria-label="Stack">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {stackItems.map((i) => (
              <SelectItem key={i.value} value={i.value}>
                {i.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {hasFilters && (
          <Button variant="ghost" size="sm" onClick={() => router.replace(openId ? `${pathname}?finding=${openId}` : pathname, { scroll: false })}>
            Clear filters
          </Button>
        )}
        {selection && <SelectButton selection={selection} />}
        {data?.score && filters.stack && (
          <span className="ml-auto text-xs text-muted-foreground">
            Stack <span className="font-mono text-foreground">{filters.stack}</span> scores{" "}
            <span className="font-mono text-foreground">{data.score.score}</span> ({data.score.grade})
          </span>
        )}
      </div>

      {isPending ? (
        <SkeletonRows label="Loading findings" rows={6} columns={4} gridClassName={`${GRID} ${NARROW.grid}`} narrowColumns={NARROW.keep.length} />
      ) : error ? (
        <ErrorText className="px-4 py-6 text-sm">Couldn&apos;t load findings.</ErrorText>
      ) : (
        <ResourceTable
          label="Findings"
          columns={columns}
          data={findings}
          grid={GRID}
        narrow={NARROW}
          getRowId={(f) => f.id}
          selection={selection}
          nameOf={(f) => `${f.ruleId} on ${f.subject}`}
          bar={selection && <AcceptBar envId={envId} selection={selection} findings={findings} />}
          groupOf={groupOf}
          groups={GROUPS}
          hrefOf={(f) => findingHref(envId, f.id)}
          onOpen={(f) => setParam("finding", f.id)}
          initialSorting={[{ id: "statusChangedAt", desc: false }]}
          empty={
            hasFilters ? (
              <EmptyState
                title="No findings match"
                description="Nothing matches these filters. Findings that were fixed or accepted only show with the status filter set to them."
                action={{ label: "Clear filters", onClick: () => router.replace(openId ? `${pathname}?finding=${openId}` : pathname, { scroll: false }) }}
              />
            ) : (summary?.subjects.length ?? 0) === 0 ? (
              <EmptyState
                icon={<ShieldIcon />}
                title="Nothing to check yet"
                description="Posture checks every container against the environment's policy: privileged mode, root users, the Docker socket, missing limits, secrets in plain env vars. Start some containers and their findings show here."
                action={canCreateStack ? { label: "Create a stack", href: `/env/${envId}/stacks/new` } : undefined}
              />
            ) : (
              <EmptyState
                icon={<ShieldIcon />}
                title="No open findings"
                description="Every running container passes the policy, or its findings were accepted with a reason. Accepted ones show with the status filter set to Accepted."
                action={{ label: "Show accepted", onClick: () => setParam("status", "accepted") }}
              />
            )
          }
        />
      )}

      <FindingSheet envId={envId} findingId={openId} onClose={() => setParam("finding", undefined)} />
    </>
  );
}
