"use client";

import type { StackDetail, StackJob } from "@rampart/shared";
import { Tabs, TabsContent, TabsTrigger } from "@rampart/ui/components/tabs";
import { WarningText } from "@rampart/ui/components/notice-text";
import { cn } from "@rampart/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { PageHeader } from "@/components/shell/page-header";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { AuditPanel } from "@/components/audit/audit-panel";
import { StackPolicyBanners, StackPolicyControl } from "@/components/policies/stack-policy";
import { SubjectFindings } from "@/components/posture/subject-findings";
import { RelativeTime } from "@/components/relative-time";
import { useCan, useReadOnlyAgent } from "@/lib/permissions";
import { STACK_TABS, type StackTab } from "@/lib/stack-tabs";
import { isGone, stackQuery } from "@/lib/stacks";
import { noun } from "@/lib/words";
import { StackActionBar, useStackActions } from "./actions";
import { EditorTab } from "./editor-tab";
import { OutputTab } from "./output-tab";
import { JobLabel, StackStatusLabel } from "./status";
import { DetailTabsList } from "@/components/detail-tabs";

const TAB_LABELS: Record<StackTab, string> = {
  services: "Services",
  findings: "Findings",
  editor: "Compose file",
  output: "Output",
  activity: "Activity",
};

const CONTAINER_DOT: Record<string, string> = {
  running: "bg-status-running",
  restarting: "bg-status-restarting",
  paused: "bg-status-restarting",
};

/** Phone (below md): the service and its containers; the image is on the container. */
const SERVICE_GRID =
  "grid-cols-[minmax(8rem,1fr)_minmax(10rem,1.4fr)_minmax(12rem,2fr)] max-md:grid-cols-[minmax(0,0.7fr)_minmax(0,1.3fr)] max-md:[&>:nth-child(2)]:hidden";

function ServicesTab({ envId, stack }: { envId: string; stack: StackDetail }) {
  if (stack.serviceList.length === 0) return <p className="px-4 py-6 text-sm text-muted-foreground">No services.</p>;
  return (
    <div role="grid" aria-label="Services">
      <div role="row" className={cn("grid h-8 items-center gap-3 border-b border-border px-4 text-xs text-muted-foreground", SERVICE_GRID)}>
        <div role="columnheader">Service</div>
        <div role="columnheader">Image</div>
        <div role="columnheader">Containers</div>
      </div>
      {stack.serviceList.map((svc) => (
        <div key={svc.name} role="row" className={cn("grid min-h-10 items-center gap-3 border-b border-row-divider px-4 py-2 text-sm", SERVICE_GRID)}>
          <div role="gridcell" className="truncate font-mono text-[13px] text-foreground">
            {svc.name}
          </div>
          <div role="gridcell" className="truncate font-mono text-xs text-muted-foreground">
            {svc.image ?? "—"}
          </div>
          <div role="gridcell" className="flex min-w-0 flex-col gap-1">
            {svc.containers.length === 0 && <span className="text-xs text-muted-foreground">Not created</span>}
            {svc.containers.map((ctr) => (
              <Link
                key={ctr.id}
                href={`/env/${envId}/containers/${ctr.id}`}
                className="flex min-w-0 items-center gap-2 text-xs hover:text-foreground"
              >
                <span aria-hidden="true" className={cn("inline-block size-2 shrink-0 rounded-full", CONTAINER_DOT[ctr.state] ?? "bg-status-exited")} />
                <span className="truncate font-mono text-foreground underline-offset-2 hover:underline">{ctr.name}</span>
                <span className="shrink-0 text-muted-foreground max-md:shrink max-md:truncate">
                  {ctr.status}
                  {ctr.health && ctr.health !== "none" && ` · ${ctr.health}`}
                </span>
              </Link>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

export function StackDetailView({
  envId,
  initial,
  initialTab = "services",
  initialJob = null,
}: {
  envId: string;
  initial: StackDetail;
  initialTab?: StackTab;
  /** ?job=: the operation whose output to show (audit rows and "View log" link here). */
  initialJob?: string | null;
}) {
  const { data: stack, error } = useQuery({ ...stackQuery(envId, initial.id), initialData: initial });
  const canOperate = useCan("stacks:operate", envId);
  const canReadAudit = useCan("audit:read");
  // Deploys change the host: not on a read-only agent (the action bar says why).
  const canManage = useCan("stacks:manage", envId);
  const readOnlyAgent = useReadOnlyAgent(envId);
  const canDeploy = canManage && !readOnlyAgent;
  const canPosture = useCan("posture:read", envId);
  const allowed: Record<StackTab, boolean> = {
    services: true,
    findings: canPosture,
    editor: stack.composeYaml !== null,
    output: canOperate,
    activity: canReadAudit,
  };
  const tabs = STACK_TABS.filter((t) => allowed[t]);
  const [tab, setTab] = useState<StackTab>(allowed[initialTab] ? initialTab : "services");
  // ⌘K can navigate to ?tab= on this same page: follow the new prop.
  const [lastInitialTab, setLastInitialTab] = useState(initialTab);
  if (initialTab !== lastInitialTab) {
    setLastInitialTab(initialTab);
    if (allowed[initialTab]) setTab(initialTab);
  }

  // The operation shown in Output; null follows the latest. A new ?job= (⌘K, a link on this page) wins.
  const [job, setJob] = useState(initialJob);
  const [lastInitialJob, setLastInitialJob] = useState(initialJob);
  if (initialJob !== lastInitialJob) {
    setLastInitialJob(initialJob);
    setJob(initialJob);
  }

  function selectTab(next: StackTab) {
    setTab(next);
    const url = new URL(window.location.href);
    if (next === "services") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    if (next !== "output") url.searchParams.delete("job");
    window.history.replaceState(window.history.state, "", url);
  }

  const selectJob = useCallback((next: string | null) => {
    setJob(next);
    const url = new URL(window.location.href);
    if (next) url.searchParams.set("job", next);
    else url.searchParams.delete("job");
    window.history.replaceState(window.history.state, "", url);
  }, []);

  function showLog(jobId: string) {
    selectJob(jobId);
    selectTab("output");
  }

  // A new operation: show its live output.
  const actions = useStackActions(envId, stack, (_job: StackJob) => {
    selectJob(null);
    selectTab("output");
  });

  // "Create & deploy" lands here with ?deploy=1: deploy through the pre-deploy check.
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const wantDeploy = params.get("deploy") === "1";
  const startRef = useRef(actions.start);
  startRef.current = actions.start;
  const deployHandled = useRef(false);
  useEffect(() => {
    if (!wantDeploy || deployHandled.current) return;
    deployHandled.current = true;
    router.replace(pathname, { scroll: false });
    if (canDeploy) startRef.current("deploy");
  }, [wantDeploy, canDeploy, router, pathname]);

  if (isGone(error)) {
    return (
      <div className="flex flex-col gap-2 px-4 py-6 text-sm">
        <p className="text-foreground">
          <span className="font-mono">{stack.name}</span> was deleted, or you no longer have access to it.
        </p>
        <Link href={`/env/${envId}/stacks`} className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
          Back to stacks
        </Link>
      </div>
    );
  }

  return (
    <>
      <PageHeader
        title={stack.name}
        parent={{ href: `/env/${envId}/stacks`, label: "Stacks" }}
        mono
        marker={stack.containsSelf ? "this Rampart" : undefined}
      >
        <StackStatusLabel status={stack.status} job={stack.lastJob} />
        <StackActionBar envId={envId} stack={stack} actions={actions} />
      </PageHeader>

      <div className="flex-1 overflow-y-auto">
        <StackPolicyBanners state={stack.policyState} />
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-4 py-3 text-xs text-muted-foreground">
          <span className="tabular-nums">
            <span className="text-foreground">{stack.containers.running}</span>/{stack.containers.total} {noun(stack.containers.total, "container")} running
          </span>
          <span className="tabular-nums">
            <span className="text-foreground">{stack.services}</span> {noun(stack.services, "service")}
          </span>
          <span>
            deployed <RelativeTime iso={stack.deployedAt} fallback="never" />
          </span>
          <span>
            saved <RelativeTime iso={stack.updatedAt} />
          </span>
          <StackPolicyControl envId={envId} stack={stack} />
          {stack.changedSinceDeploy && stack.deployedAt && <WarningText as="span">changed since the last deploy</WarningText>}
          {stack.lastDeploy && (
            <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
              last deploy <JobLabel job={stack.lastDeploy} />
              {stack.lastDeploy.exitCode !== null && stack.lastDeploy.status !== "succeeded" && (
                <span className="font-mono">exit code {stack.lastDeploy.exitCode}</span>
              )}
              <RelativeTime iso={stack.lastDeploy.finishedAt ?? stack.lastDeploy.startedAt} />
              {canOperate && (
                <button
                  type="button"
                  onClick={() => stack.lastDeploy && showLog(stack.lastDeploy.id)}
                  className="text-foreground underline decoration-primary underline-offset-4 hover:decoration-2"
                >
                  View log
                </button>
              )}
            </span>
          )}
          {stack.lastJob && stack.lastJob.id !== stack.lastDeploy?.id && (
            <span>
              last operation <JobLabel job={stack.lastJob} />
            </span>
          )}
        </div>

        <Tabs value={tab} onValueChange={(v) => selectTab(v as StackTab)} className="gap-0">
          <DetailTabsList value={tab} className="border-t">
            {tabs.map((t) => (
              <TabsTrigger key={t} value={t} className="flex-none">
                {TAB_LABELS[t]}
                {t === "output" && stack.lastJob?.status === "running" && (
                  <span aria-label="running" className="ml-1 size-1.5 rounded-full bg-status-running" />
                )}
              </TabsTrigger>
            ))}
          </DetailTabsList>
          <TabsContent value="services">
            <ServicesTab envId={envId} stack={stack} />
          </TabsContent>
          {canPosture && (
            <TabsContent value="findings">
              <SubjectFindings envId={envId} filter={{ stack: stack.name }} label="Stack score" showSubject />
            </TabsContent>
          )}
          {allowed.editor && (
            // Kept mounted so unsaved edits survive a tab switch.
            <TabsContent value="editor" keepMounted>
              <EditorTab envId={envId} stack={stack} busy={actions.busy} onDeploy={() => actions.start("deploy")} />
            </TabsContent>
          )}
          {canOperate && (
            <TabsContent value="output" keepMounted>
              <OutputTab
                envId={envId}
                stackId={stack.id}
                lastJob={stack.lastJob}
                selected={job}
                onSelect={selectJob}
                onDeploy={canDeploy ? () => actions.start("deploy") : undefined}
              />
            </TabsContent>
          )}
          {canReadAudit && (
            <TabsContent value="activity">
              <AuditPanel
                filters={{ targetType: "stack", target: stack.id, env: envId }}
                limit={50}
                moreHref={`/audit?${new URLSearchParams({ env: envId, targetType: "stack", target: stack.id })}`}
                compact
                emptyText="No recorded activity for this stack."
              />
            </TabsContent>
          )}
        </Tabs>
      </div>
      {actions.element}
    </>
  );
}
