"use client";

import type { ContainerDetail, ContainerStats } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Spinner } from "@rampart/ui/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@rampart/ui/components/tabs";
import { toast } from "@rampart/ui/components/toast";
import { useQuery } from "@tanstack/react-query";
import { ChevronDownIcon, EyeIcon, EyeOffIcon } from "lucide-react";
import { PageHeader } from "@/components/shell/page-header";
import { useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { ApiRequestError } from "@/lib/api/errors";
import { containerApi, containerDetailStatsQuery, containerQuery, formatPorts } from "@/lib/containers";
import { formatBytes } from "@/lib/environments";
import { AuditPanel } from "@/components/audit/audit-panel";
import { CONTAINER_TABS, type ContainerTab } from "@/lib/container-tabs";
import { useCan, useReadOnlyAgent } from "@/lib/permissions";
import { ContainerActionsMenu, useContainerActions } from "./actions";
import { SubjectFindings } from "@/components/posture/subject-findings";
import { ImageCveSummary } from "@/components/vulnerabilities/image-cve-summary";
import { LogsTab } from "./logs-tab";
import { ContainerStateLabel } from "./status";
import { TerminalTab } from "./terminal-tab";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="flex h-8 items-center bg-group-header px-4 text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function Row({ label, children, mono }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex min-h-10 items-center gap-4 border-b border-row-divider px-4 py-2 text-sm">
      <div className="w-44 shrink-0 text-muted-foreground">{label}</div>
      <div className={mono ? "min-w-0 font-mono text-xs break-all text-foreground" : "min-w-0 text-foreground"}>{children}</div>
    </div>
  );
}

const Muted = ({ children }: { children: React.ReactNode }) => <span className="text-muted-foreground">{children}</span>;

function StatsStrip({ stats }: { stats: ContainerStats }) {
  const cells = [
    { label: "CPU", value: stats.cpuPercent == null ? "—" : `${stats.cpuPercent.toFixed(1)}%` },
    { label: "Memory", value: `${formatBytes(stats.memoryUsed)}`, detail: stats.memoryLimit ? `of ${formatBytes(stats.memoryLimit)}` : undefined },
    { label: "Network", value: `${formatBytes(stats.networkRx)} in`, detail: `${formatBytes(stats.networkTx)} out` },
    { label: "Block I/O", value: `${formatBytes(stats.blockRead)} read`, detail: `${formatBytes(stats.blockWrite)} written` },
    { label: "Processes", value: String(stats.pids) },
  ];
  return (
    <dl className="grid grid-cols-2 border-b border-border md:grid-cols-5">
      {cells.map((cell) => (
        <div key={cell.label} className="flex flex-col gap-0.5 border-r border-border px-4 py-3 last:border-r-0">
          <dt className="text-xs text-muted-foreground">{cell.label}</dt>
          <dd className="flex items-baseline gap-1.5">
            <span className="font-medium tabular-nums text-foreground">{cell.value}</span>
            {cell.detail && <span className="text-xs text-muted-foreground">{cell.detail}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function OverviewTab({ envId, c }: { envId: string; c: ContainerDetail }) {
  const cpus = c.resources.nanoCpus ? c.resources.nanoCpus / 1e9 : 0;
  return (
    <div className="flex flex-col">
      <ImageCveSummary envId={envId} imageId={c.imageId} />
      <Section title="Ports">
        {c.ports.length === 0 ? <Row label="Published">{<Muted>None</Muted>}</Row> : <Row label="Published" mono>{formatPorts(c.ports)}</Row>}
      </Section>
      <Section title="Mounts">
        {c.mounts.length === 0 && <Row label="Mounts">{<Muted>None</Muted>}</Row>}
        {c.mounts.map((m) => (
          <Row key={m.destination} label={m.type === "volume" && m.name ? `volume ${m.name.slice(0, 24)}` : m.type} mono>
            {m.source} → {m.destination}
            {m.readOnly && <Muted> (read-only)</Muted>}
          </Row>
        ))}
      </Section>
      <Section title="Networks">
        {c.networks.length === 0 && <Row label="Networks">{<Muted>None</Muted>}</Row>}
        {c.networks.map((n) => (
          <Row key={n.name} label={n.name} mono>
            {n.ipAddress ?? "—"}
            {n.aliases.length > 0 && <Muted> · {n.aliases.join(", ")}</Muted>}
          </Row>
        ))}
      </Section>
      <Section title="Runtime">
        <Row label="Restart policy" mono>
          {c.restartPolicy.name}
          {c.restartPolicy.maxRetries > 0 && ` (max ${c.restartPolicy.maxRetries})`}
        </Row>
        <Row label="Memory limit">{c.resources.memoryBytes ? formatBytes(c.resources.memoryBytes) : <Muted>No limit</Muted>}</Row>
        <Row label="CPU limit">{cpus ? `${cpus} CPUs` : <Muted>No limit</Muted>}</Row>
        <Row label="PIDs limit">{c.resources.pidsLimit ?? <Muted>No limit</Muted>}</Row>
        <Row label="User" mono>{c.user || <Muted>image default (often root)</Muted>}</Row>
        <Row label="Privileged">{c.privileged ? "Yes" : "No"}</Row>
        <Row label="Read-only root filesystem">{c.readOnlyRootfs ? "Yes" : "No"}</Row>
        <Row label="Command" mono>{[...c.entrypoint, ...c.command].map((a) => a.value).join(" ") || <Muted>image default</Muted>}</Row>
      </Section>
      <Section title={`Labels (${c.labels.length})`}>
        {c.labels.length === 0 && <Row label="Labels">{<Muted>None</Muted>}</Row>}
        {c.labels.map((l) => (
          <Row key={l.key} label={l.key} mono>
            {l.value}
            {l.redacted && <Muted> · redacted</Muted>}
          </Row>
        ))}
      </Section>
    </div>
  );
}

function EnvTab({ envId, c }: { envId: string; c: ContainerDetail }) {
  const canManage = useCan("containers:manage", envId);
  // Revealed values live only in this component's memory, never in the query cache.
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);

  async function reveal(name: string) {
    setBusy(name);
    try {
      const value = await containerApi.reveal(envId, c.id, name);
      setRevealed((r) => ({ ...r, [name]: value }));
    } catch (error) {
      toast.add({ type: "error", title: `Couldn't reveal ${name}`, description: error instanceof ApiRequestError ? error.message : undefined });
    } finally {
      setBusy(null);
    }
  }

  if (c.env.length === 0) return <p className="px-4 py-6 text-sm text-muted-foreground">No environment variables.</p>;
  return (
    <div>
      <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground">
        Values that look like secrets are masked for everyone.{" "}
        {canManage ? "Revealing one is recorded in the audit log." : "Only admins can reveal them."}
      </p>
      {c.env.map((e) => {
        const shown = revealed[e.name];
        return (
          <div key={e.name} className="flex min-h-10 items-center gap-4 border-b border-row-divider px-4 py-2">
            <div className="w-64 shrink-0 truncate font-mono text-xs text-foreground">{e.name}</div>
            <div className="min-w-0 flex-1 font-mono text-xs break-all text-muted-foreground">
              {shown ?? e.value}
              {e.redacted && shown === undefined && <span className="ml-2 font-sans">· redacted</span>}
            </div>
            {e.redacted && canManage && (
              shown === undefined ? (
                <Button variant="ghost" size="sm" onClick={() => void reveal(e.name)} disabled={busy !== null}>
                  {busy === e.name ? <Spinner data-icon="inline-start" /> : <EyeIcon data-icon="inline-start" />}
                  Reveal
                </Button>
              ) : (
                <Button variant="ghost" size="sm" onClick={() => setRevealed(({ [e.name]: _, ...rest }) => rest)}>
                  <EyeOffIcon data-icon="inline-start" />
                  Hide
                </Button>
              )
            )}
          </div>
        );
      })}
    </div>
  );
}

function InspectTab({ c }: { c: ContainerDetail }) {
  return (
    <div className="flex flex-col">
      <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground">
        Full <span className="font-mono">docker inspect</span> output with secrets masked.
      </p>
      <pre className="overflow-auto p-4 font-mono text-xs leading-5 text-foreground">{JSON.stringify(c.inspect, null, 2)}</pre>
    </div>
  );
}

function ActivityTab({ envId, c }: { envId: string; c: ContainerDetail }) {
  // Matched by id OR name: a compose recreate gives the container a new id.
  const filters = { targetType: "container", target: c.id, targetName: c.name, env: envId };
  return (
    <AuditPanel
      filters={filters}
      limit={50}
      moreHref={`/audit?${new URLSearchParams({ env: envId, targetType: "container", target: c.id, targetName: c.name })}`}
      compact
      isPrevious={(e) => e.targetRef !== c.id}
      emptyText="No recorded activity for this container."
    />
  );
}

const TAB_LABELS: Record<ContainerTab, string> = {
  overview: "Overview",
  findings: "Findings",
  logs: "Logs",
  terminal: "Terminal",
  env: "Env",
  inspect: "Inspect",
  activity: "Activity",
};

export function ContainerDetailView({
  envId,
  initial,
  initialTab = "overview",
}: {
  envId: string;
  initial: ContainerDetail;
  initialTab?: ContainerTab;
}) {
  const { data: c } = useQuery({ ...containerQuery(envId, initial.id), initialData: initial });
  const running = c.state.status === "running";
  const { data: stats } = useQuery({ ...containerDetailStatsQuery(envId, c.id), enabled: running });
  const canReadAudit = useCan("audit:read");
  const canLogs = useCan("containers:logs", envId);
  const canExec = useCan("containers:exec", envId);
  const readOnlyAgent = useReadOnlyAgent(envId);
  const canPosture = useCan("posture:read", envId);
  const actions = useContainerActions();
  const allowed: Record<ContainerTab, boolean> = {
    overview: true,
    findings: canPosture,
    logs: canLogs,
    terminal: canExec,
    env: true,
    inspect: true,
    activity: canReadAudit,
  };
  const tabs = CONTAINER_TABS.filter((t) => allowed[t]);
  const [tab, setTab] = useState<ContainerTab>(allowed[initialTab] ? initialTab : "overview");
  // ⌘K can navigate to ?tab= on this same page: follow the new prop.
  const [lastInitialTab, setLastInitialTab] = useState(initialTab);
  if (initialTab !== lastInitialTab) {
    setLastInitialTab(initialTab);
    if (allowed[initialTab]) setTab(initialTab);
  }

  // Access can shrink while the page is open (a socket closed with
  // permission_revoked refreshes `me`): don't leave an empty tab selected.
  const shownTab: ContainerTab = allowed[tab] ? tab : "overview";

  function selectTab(next: ContainerTab) {
    setTab(next);
    // Keep ?tab= shareable without a navigation (and without remounting the page).
    const url = new URL(window.location.href);
    if (next === "overview") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(window.history.state, "", url);
  }

  return (
    <>
      <PageHeader
        title={c.name}
        parent={{ href: `/env/${envId}/containers`, label: "Containers" }}
        mono
        marker={c.isSelf ? "this Rampart" : c.isAgent ? "this environment's agent" : undefined}
      >
        <ContainerStateLabel state={c.state.status} health={c.state.health?.status ?? null} transit={actions?.transit(c.id) ?? null} />
        <ContainerActionsMenu
          container={{ id: c.id, name: c.name, image: c.image, isSelf: c.isSelf, isAgent: c.isAgent, state: c.state.status }}
          showOpen={false}
          trigger={
            <Button variant="secondary" size="sm">
              Actions
              <ChevronDownIcon data-icon="inline-end" />
            </Button>
          }
        />
      </PageHeader>

      <div className="flex-1 overflow-y-auto">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-3 text-xs text-muted-foreground">
          <span className="font-mono text-foreground">{c.image}</span>
          {c.stack && <span>stack {c.stack}</span>}
          <span>
            created <RelativeTime iso={c.created} />
          </span>
          {c.state.startedAt && running && (
            <span>
              started <RelativeTime iso={c.state.startedAt} />
            </span>
          )}
          {!running && c.state.exitCode !== null && <span className="font-mono">exit code {c.state.exitCode}</span>}
          {c.state.oomKilled && <span className="text-severity-critical">killed: out of memory</span>}
        </div>

        {running && stats && (
          <div className="border-t border-border">
            <StatsStrip stats={stats} />
          </div>
        )}

        <Tabs value={shownTab} onValueChange={(v) => selectTab(v as ContainerTab)} className="gap-0">
          <TabsList variant="line" className="h-10 w-full justify-start gap-2 rounded-none border-b border-border px-4">
            {tabs.map((t) => (
              <TabsTrigger key={t} value={t} className="flex-none">
                {TAB_LABELS[t]}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="overview">
            <OverviewTab envId={envId} c={c} />
          </TabsContent>
          {canPosture && (
            <TabsContent value="findings">
              <SubjectFindings envId={envId} filter={{ container: c.id }} label={c.stack ? "Service score" : "Container score"} showSubject={false} />
            </TabsContent>
          )}
          {canLogs && (
            <TabsContent value="logs">
              <LogsTab envId={envId} containerId={c.id} />
            </TabsContent>
          )}
          {canExec && (
            // Kept mounted so switching tabs doesn't end a shell session.
            <TabsContent value="terminal" keepMounted>
              {c.isSelf ? (
                <p className="px-4 py-6 text-sm text-muted-foreground">
                  Terminals into Rampart's own container are disabled: it holds the Docker socket, which is root on the host.
                </p>
              ) : readOnlyAgent ? (
                <p className="px-4 py-6 text-sm text-muted-foreground">
                  This agent is read-only: it refuses terminals. Run the agent in full mode on that host to open one.
                </p>
              ) : running ? (
                <TerminalTab envId={envId} containerId={c.id} defaultUser={c.user} />
              ) : (
                <p className="px-4 py-6 text-sm text-muted-foreground">Start the container to open a terminal.</p>
              )}
            </TabsContent>
          )}
          <TabsContent value="env">
            <EnvTab envId={envId} c={c} />
          </TabsContent>
          <TabsContent value="inspect">
            <InspectTab c={c} />
          </TabsContent>
          {canReadAudit && (
            <TabsContent value="activity">
              <ActivityTab envId={envId} c={c} />
            </TabsContent>
          )}
        </Tabs>
      </div>
    </>
  );
}
