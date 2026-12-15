"use client";

import type { ContainerAction, ContainerSummary } from "@rampart/shared";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@rampart/ui/components/command";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BellIcon,
  BoxIcon,
  BugIcon,
  ScanSearchIcon,
  ArrowDownToLineIcon,
  DatabaseIcon,
  ExternalLinkIcon,
  HomeIcon,
  LayersIcon,
  NetworkIcon,
  PackageIcon,
  LayoutGridIcon,
  PlayIcon,
  PlusIcon,
  RadioTowerIcon,
  RotateCwIcon,
  ScrollTextIcon,
  ShieldCheckIcon,
  ServerIcon,
  SettingsIcon,
  SquareIcon,
  Trash2Icon,
  ScrollIcon,
  RocketIcon,
  ShieldIcon,
  ShieldAlertIcon,
  TerminalSquareIcon,
  UploadIcon,
  UserCogIcon,
  UserPlusIcon,
  UsersIcon,
} from "lucide-react";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useContainerActions } from "@/components/containers/actions";
import { StatusDot } from "@/components/environments/status";
import { toast } from "@rampart/ui/components/toast";
import { verifyAudit } from "@/lib/audit";
import { containersQuery, isRunning } from "@/lib/containers";
import { environmentsQuery } from "@/lib/environments";
import { REQUIRED_ROLE, useCan, useHostChange, useMe } from "@/lib/permissions";
import { stacksQuery } from "@/lib/stacks";
import { imagesQuery, networksQuery, volumesQuery } from "@/lib/resources";
import { imageDisplayName } from "@rampart/shared";
import { RULES } from "@rampart/policy";
import { ApiRequestError } from "@/lib/api/errors";
import { findingHref, findingsQuery, postureApi, postureKeys, SEVERITY_LABEL } from "@/lib/posture";
import { cveHitsQuery, VULN_ID_PATTERN, vulnApi, vulnImageHref, vulnKeys } from "@/lib/vulnerabilities";

export const OPEN_PALETTE_EVENT = "rampart:open-palette";

export function openCommandPalette() {
  window.dispatchEvent(new Event(OPEN_PALETTE_EVENT));
}

/** ⌘K / Ctrl+K: jump to environments, containers and settings; act on a container. */
export function CommandPalette() {
  const router = useRouter();
  const me = useMe();
  const { envId } = useParams<{ envId?: string }>();
  const actions = useContainerActions();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<ContainerSummary | null>(null);

  const canRead = useCan("containers:read", envId ?? null);
  // Host changes are left out on a read-only agent (it would refuse them).
  const canOperate = useHostChange("containers:operate", envId ?? null).allowed;
  const canManage = useHostChange("containers:manage", envId ?? null).allowed;
  const canLogs = useCan("containers:logs", envId ?? null);
  const canExec = useHostChange("containers:exec", envId ?? null).allowed;
  const canTerminal = (c: ContainerSummary) => canExec && isRunning(c) && !c.isSelf;
  const canManageEnvs = me.permissions.includes("environments:manage");
  const canReadAudit = me.permissions.includes("audit:read");
  const canReadStacks = useCan("stacks:read", envId ?? null);
  const canManageStacks = useCan("stacks:manage", envId ?? null);
  const queryClient = useQueryClient();
  const canReadResources = useCan("resources:read", envId ?? null);
  const canPull = useHostChange("images:pull", envId ?? null).allowed;
  const canManageResources = useHostChange("resources:manage", envId ?? null).allowed;
  const canPosture = useCan("posture:read", envId ?? null);
  const canScans = useCan("scans:read", envId ?? null);
  const canScan = useCan("scans:run", envId ?? null);
  const vulnId = search.trim().toUpperCase();
  const isVulnId = VULN_ID_PATTERN.test(vulnId);

  async function scanImage(imageId: string, name: string) {
    if (!envId) return;
    setOpenState(false);
    try {
      const { outcome } = await vulnApi.scan(envId, imageId);
      void queryClient.invalidateQueries({ queryKey: vulnKeys.all(envId) });
      // The Activity island reads the queue from the scanner status.
      void queryClient.invalidateQueries({ queryKey: vulnKeys.scanner });
      toast.add({ type: "success", title: outcome === "already_queued" ? "Already queued" : "Scan queued", description: name });
    } catch (e) {
      toast.add({ type: "error", title: "Couldn't queue the scan", description: e instanceof Error ? e.message : undefined });
    }
  }

  /** Jump to a CVE: the first image on this host that has it, with its panel open. */
  async function jumpToVuln(id: string) {
    if (!envId) return;
    setOpenState(false);
    try {
      const hits = await queryClient.fetchQuery(cveHitsQuery(envId, id));
      const first = hits[0];
      if (!first) {
        toast.add({ type: "info", title: `${id} not found`, description: "No scanned image on this host has it." });
        return;
      }
      router.push(`${vulnImageHref(envId, first.imageId)}?cve=${encodeURIComponent(id)}`);
      if (hits.length > 1) toast.add({ type: "info", title: `${id} is in ${hits.length} images`, description: "The panel lists the others." });
    } catch (e) {
      toast.add({ type: "error", title: "Couldn't search", description: e instanceof Error ? e.message : undefined });
    }
  }

  async function verifyIntegrity() {
    setOpenState(false);
    try {
      const result = await verifyAudit();
      toast.add(
        result.ok
          ? { type: "success", title: "Audit log intact", description: `All ${result.rows} entries verify.` }
          : {
              type: "error",
              title: "Audit chain broken",
              description: `At entry #${result.brokenAt.seq ?? "?"}. Open the audit log for details.`,
            },
      );
    } catch {
      toast.add({ type: "error", title: "Couldn't verify the audit log" });
    }
  }

  const { data: environments = [] } = useQuery({
    ...environmentsQuery(),
    enabled: open,
  });
  const { data: containers = [] } = useQuery({
    ...containersQuery(envId ?? ""),
    enabled: open && Boolean(envId) && canRead,
  });

  const { data: stackList } = useQuery({
    ...stacksQuery(envId ?? ""),
    enabled: open && Boolean(envId) && canReadStacks,
  });
  const stacks = stackList?.stacks ?? [];
  // Resources load only while searching: hosts can have hundreds.
  const searchResources = open && Boolean(envId) && canReadResources && search.length > 0;
  const { data: images = [] } = useQuery({ ...imagesQuery(envId ?? ""), enabled: searchResources });
  const { data: volumes = [] } = useQuery({ ...volumesQuery(envId ?? ""), enabled: searchResources });
  const { data: networks = [] } = useQuery({ ...networksQuery(envId ?? ""), enabled: searchResources });

  // Findings load only while searching too.
  const { data: findingList } = useQuery({
    ...findingsQuery(envId ?? "", { status: ["open", "accepted"] }),
    enabled: open && Boolean(envId) && canPosture && search.length > 0,
  });
  const findings = findingList?.findings ?? [];

  async function reevaluate() {
    setOpenState(false);
    if (!envId) return;
    try {
      const summary = await postureApi.evaluate(envId);
      void queryClient.invalidateQueries({ queryKey: postureKeys.all(envId) });
      const open = summary.counts.critical + summary.counts.high + summary.counts.medium + summary.counts.low;
      toast.add({ type: "success", title: "Posture re-evaluated", description: `Score ${summary.score} (${summary.grade}), ${open} open finding${open === 1 ? "" : "s"}.` });
    } catch (error) {
      const description =
        error instanceof ApiRequestError && error.status === 429 ? "Already evaluated in the last 10 seconds." : error instanceof Error ? error.message : undefined;
      toast.add({ type: "error", title: "Couldn't re-evaluate", description });
    }
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setOpen((o) => !o);
      }
    }
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_PALETTE_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_PALETTE_EVENT, onOpen);
    };
  }, []);

  function setOpenState(next: boolean) {
    setOpen(next);
    if (!next) {
      setSelected(null);
      setSearch("");
    }
  }

  function go(href: string) {
    setOpenState(false);
    router.push(href);
  }

  function run(action: ContainerAction) {
    if (!selected || !actions) return;
    actions.act(selected, action);
    setOpenState(false);
  }

  const reason = (permission: "containers:operate" | "containers:manage") => (
    <CommandShortcut>needs {REQUIRED_ROLE[permission]}</CommandShortcut>
  );

  return (
    <CommandDialog
      open={open}
      onOpenChange={setOpenState}
      title="Command palette"
      description="Jump to a page or act on a container"
    >
      {/* CommandDialog is only the dialog shell; cmdk needs its <Command> root. */}
      <Command>
        <CommandInput
          value={search}
          onValueChange={setSearch}
          placeholder={
            selected
              ? `Actions for ${selected.name}…`
              : "Search environments, containers, settings…"
          }
          onKeyDown={(e) => {
            if (e.key === "Backspace" && search === "" && selected) {
              e.preventDefault();
              setSelected(null);
            }
          }}
        />
        <CommandList>
          <CommandEmpty>No results.</CommandEmpty>

          {selected ? (
            <CommandGroup heading={selected.name}>
              <CommandItem
                onSelect={() => go(`/env/${envId}/containers/${selected.id}`)}
              >
                <ExternalLinkIcon />
                Open
              </CommandItem>
              {canLogs && (
                <CommandItem onSelect={() => go(`/env/${envId}/containers/${selected.id}?tab=logs`)}>
                  <ScrollIcon />
                  Logs
                </CommandItem>
              )}
              {canTerminal(selected) && (
                <CommandItem onSelect={() => go(`/env/${envId}/containers/${selected.id}?tab=terminal`)}>
                  <TerminalSquareIcon />
                  Terminal
                </CommandItem>
              )}
              <CommandItem
                disabled={!canOperate || isRunning(selected)}
                onSelect={() => run("start")}
              >
                <PlayIcon />
                Start
                {!canOperate && reason("containers:operate")}
              </CommandItem>
              <CommandItem
                disabled={!canOperate || !isRunning(selected)}
                onSelect={() => run("stop")}
              >
                <SquareIcon />
                Stop
                {!canOperate && reason("containers:operate")}
              </CommandItem>
              <CommandItem
                disabled={!canOperate || !isRunning(selected)}
                onSelect={() => run("restart")}
              >
                <RotateCwIcon />
                Restart
                {!canOperate && reason("containers:operate")}
              </CommandItem>
              <CommandItem
                disabled={!canManage}
                onSelect={() => {
                  if (!actions) return;
                  actions.remove(selected);
                  setOpenState(false);
                }}
              >
                <Trash2Icon />
                Remove…
                {!canManage && reason("containers:manage")}
              </CommandItem>
            </CommandGroup>
          ) : (
            <>
              <CommandGroup heading="Go to">
                <CommandItem value="home start" onSelect={() => go("/")}>
                  <HomeIcon />
                  Home
                </CommandItem>
                {environments.length >= 2 && (
                  <CommandItem value="fleet all environments" onSelect={() => go("/")}>
                    <ServerIcon />
                    Fleet
                  </CommandItem>
                )}
                {envId && (
                  <>
                    <CommandItem
                      value="overview"
                      onSelect={() => go(`/env/${envId}`)}
                    >
                      <LayoutGridIcon />
                      Overview
                    </CommandItem>
                    <CommandItem
                      value="containers list"
                      onSelect={() => go(`/env/${envId}/containers`)}
                    >
                      <BoxIcon />
                      Containers
                    </CommandItem>
                    {canReadStacks && (
                      <CommandItem value="stacks list compose" onSelect={() => go(`/env/${envId}/stacks`)}>
                        <LayersIcon />
                        Stacks
                      </CommandItem>
                    )}
                    {canReadResources && (
                      <>
                        <CommandItem value="images list" onSelect={() => go(`/env/${envId}/images`)}>
                          <PackageIcon />
                          Images
                        </CommandItem>
                        <CommandItem value="volumes list" onSelect={() => go(`/env/${envId}/volumes`)}>
                          <DatabaseIcon />
                          Volumes
                        </CommandItem>
                        <CommandItem value="networks list" onSelect={() => go(`/env/${envId}/networks`)}>
                          <NetworkIcon />
                          Networks
                        </CommandItem>
                      </>
                    )}
                    {canPull && (
                      <CommandItem value="pull image docker" onSelect={() => go(`/env/${envId}/images?pull=1`)}>
                        <ArrowDownToLineIcon />
                        Pull image…
                      </CommandItem>
                    )}
                    {canManageResources && (
                      <>
                        <CommandItem value="prune images unused dangling" onSelect={() => go(`/env/${envId}/images?prune=1`)}>
                          <Trash2Icon />
                          Prune images…
                        </CommandItem>
                        <CommandItem value="prune volumes unused" onSelect={() => go(`/env/${envId}/volumes?prune=1`)}>
                          <Trash2Icon />
                          Prune volumes…
                        </CommandItem>
                        <CommandItem value="prune networks unused" onSelect={() => go(`/env/${envId}/networks?prune=1`)}>
                          <Trash2Icon />
                          Prune networks…
                        </CommandItem>
                      </>
                    )}
                    {canPosture && (
                      <>
                        <CommandItem value="posture findings security score" onSelect={() => go(`/env/${envId}/posture`)}>
                          <ShieldIcon />
                          Posture
                        </CommandItem>
                        <CommandItem value="re-evaluate now posture findings" onSelect={() => void reevaluate()}>
                          <RotateCwIcon />
                          Re-evaluate now
                        </CommandItem>
                      </>
                    )}
                    {canScans && (
                      <CommandItem value="vulnerabilities cve trivy scan results" onSelect={() => go(`/env/${envId}/vulnerabilities`)}>
                        <BugIcon />
                        Vulnerabilities
                      </CommandItem>
                    )}
                    {canScan && (
                      <CommandItem value="scan image trivy vulnerabilities" onSelect={() => go(`/env/${envId}/vulnerabilities?show=all`)}>
                        <ScanSearchIcon />
                        Scan image…
                      </CommandItem>
                    )}
                    {canManageStacks && (
                      <CommandItem value="new stack create compose" onSelect={() => go(`/env/${envId}/stacks/new`)}>
                        <LayersIcon />
                        New stack
                      </CommandItem>
                    )}
                  </>
                )}
                {canReadAudit && (
                  <>
                    <CommandItem value="open audit log" onSelect={() => go("/audit")}>
                      <ScrollTextIcon />
                      Open audit log
                    </CommandItem>
                    <CommandItem
                      value="verify audit integrity chain"
                      onSelect={() => void verifyIntegrity()}
                    >
                      <ShieldCheckIcon />
                      Verify audit integrity
                    </CommandItem>
                  </>
                )}
                <CommandItem value="policies settings gate block warn strict baseline yaml" onSelect={() => go("/settings/policies")}>
                  <ShieldCheckIcon />
                  Policies
                </CommandItem>
                {me.permissions.includes("policies:manage") && (
                  <CommandItem value="import policy yaml" onSelect={() => go("/settings/policies?import=1")}>
                    <UploadIcon />
                    Import policy YAML
                  </CommandItem>
                )}
                {me.permissions.includes("scans:read") && (
                  <CommandItem value="settings scanner trivy database" onSelect={() => go("/settings/scanner")}>
                    <SettingsIcon />
                    Settings: Scanner
                  </CommandItem>
                )}
                {canManageEnvs && (
                  <CommandItem
                    value="settings environments"
                    onSelect={() => go("/settings/environments")}
                  >
                    <SettingsIcon />
                    Settings: Environments
                  </CommandItem>
                )}
                {canManageEnvs && (
                  <CommandItem value="add an agent remote host environment enroll connect server" onSelect={() => go("/settings/environments?add=agent")}>
                    <RadioTowerIcon />
                    Add an agent
                  </CommandItem>
                )}
                {canManageEnvs &&
                  environments
                    .filter((env) => env.type === "agent")
                    .map((env) => (
                      <CommandItem
                        key={`agent-${env.id}`}
                        value={`agent ${env.name} manage re-enroll revoke pin fingerprint`}
                        onSelect={() => go(`/settings/environments?agent=${env.id}`)}
                      >
                        <RadioTowerIcon />
                        Agent: <span className="font-mono text-xs">{env.name}</span>
                      </CommandItem>
                    ))}
                {me.permissions.includes("notifications:manage") && (
                  <>
                    <CommandItem value="notifications settings alerts channels webhook slack discord ntfy gotify telegram email" onSelect={() => go("/settings/notifications")}>
                      <BellIcon />
                      Notifications
                    </CommandItem>
                    <CommandItem value="add notification channel alert webhook slack email" onSelect={() => go("/settings/notifications/new")}>
                      <PlusIcon />
                      Add notification channel
                    </CommandItem>
                  </>
                )}
                {me.permissions.includes("users:manage") && (
                  <CommandItem value="invite user teammate add" onSelect={() => go("/settings/users?invite=1")}>
                    <UserPlusIcon />
                    Invite user
                  </CommandItem>
                )}
                {me.permissions.includes("users:read") && (
                  <CommandItem value="users people roles access settings" onSelect={() => go("/settings/users")}>
                    <UsersIcon />
                    Users
                  </CommandItem>
                )}
                <CommandItem value="my account password two-factor 2fa sessions" onSelect={() => go("/settings/account")}>
                  <UserCogIcon />
                  My account
                </CommandItem>
              </CommandGroup>
              {environments.length > 0 && (
                <CommandGroup heading="Environments">
                  {environments.map((env) => (
                    <CommandItem
                      key={env.id}
                      value={`environment ${env.name}`}
                      onSelect={() => go(`/env/${env.id}`)}
                    >
                      <ServerIcon />
                      <span className="font-mono text-xs">{env.name}</span>
                      <CommandShortcut className="flex items-center gap-1.5">
                        <StatusDot status={env.status} />
                        {env.status}
                      </CommandShortcut>
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
              {containers.length > 0 && (
                <CommandGroup heading="Containers">
                  {containers.map((c) => (
                    <CommandItem
                      key={c.id}
                      value={`container ${c.name} ${c.image} ${c.id.slice(0, 12)}`}
                      onSelect={() => {
                        setSelected(c);
                        setSearch("");
                      }}
                    >
                      <BoxIcon />
                      <span className="truncate font-mono text-xs">
                        {c.name}
                      </span>
                      <CommandShortcut className="truncate font-mono">
                        {c.image}
                      </CommandShortcut>
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
              {stacks.length > 0 && (
                <CommandGroup heading="Stacks">
                  {stacks.map((st) => (
                    <CommandItem key={st.id} value={`stack: ${st.name}`} onSelect={() => go(`/env/${envId}/stacks/${st.id}`)}>
                      <LayersIcon />
                      Stack: <span className="truncate font-mono text-xs">{st.name}</span>
                    </CommandItem>
                  ))}
                  {search &&
                    canManageStacks &&
                    stacks
                      .filter((st) => !st.containsSelf && st.lastJob?.status !== "running")
                      .map((st) => (
                        // The stack page runs the pre-deploy check, then deploys.
                        <CommandItem key={`deploy-${st.id}`} value={`deploy ${st.name}`} onSelect={() => go(`/env/${envId}/stacks/${st.id}?deploy=1`)}>
                          <RocketIcon />
                          Deploy <span className="truncate font-mono text-xs">{st.name}</span>
                          {st.changedSinceDeploy && <CommandShortcut>changed</CommandShortcut>}
                        </CommandItem>
                      ))}
                </CommandGroup>
              )}
              {searchResources && images.length + volumes.length + networks.length > 0 && (
                <CommandGroup heading="Resources">
                  {images
                    .filter((i) => !i.dangling)
                    .map((i) => (
                      <CommandItem key={i.id} value={`image: ${i.tags.join(" ")} ${i.shortId}`} onSelect={() => go(`/env/${envId}/images/${i.id.replace(/^sha256:/, "")}`)}>
                        <PackageIcon />
                        Image: <span className="truncate font-mono text-xs">{imageDisplayName(i)}</span>
                      </CommandItem>
                    ))}
                  {volumes
                    .filter((v) => !v.anonymous)
                    .map((v) => (
                      <CommandItem key={v.name} value={`volume: ${v.name}`} onSelect={() => go(`/env/${envId}/volumes/${encodeURIComponent(v.name)}`)}>
                        <DatabaseIcon />
                        Volume: <span className="truncate font-mono text-xs">{v.name}</span>
                      </CommandItem>
                    ))}
                  {networks.map((n) => (
                    <CommandItem key={n.id} value={`network: ${n.name}`} onSelect={() => go(`/env/${envId}/networks/${n.id}`)}>
                      <NetworkIcon />
                      Network: <span className="truncate font-mono text-xs">{n.name}</span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
              {envId && canScans && isVulnId && (
                <CommandGroup heading="Vulnerabilities">
                  <CommandItem value={`jump ${vulnId} ${search}`} onSelect={() => void jumpToVuln(vulnId)}>
                    <BugIcon />
                    Find <span className="font-mono text-xs">{vulnId}</span> on this host
                  </CommandItem>
                </CommandGroup>
              )}
              {searchResources && canScan && images.length > 0 && (
                <CommandGroup heading="Scan">
                  {images
                    .filter((i) => !i.dangling)
                    .map((i) => (
                      <CommandItem key={`scan-${i.id}`} value={`scan: ${i.tags.join(" ")} ${i.shortId}`} onSelect={() => void scanImage(i.id, imageDisplayName(i))}>
                        <ScanSearchIcon />
                        Scan: <span className="truncate font-mono text-xs">{imageDisplayName(i)}</span>
                      </CommandItem>
                    ))}
                  {images
                    .filter((i) => !i.dangling)
                    .map((i) => (
                      <CommandItem key={`vulns-${i.id}`} value={`vulnerabilities: ${i.tags.join(" ")} ${i.shortId}`} onSelect={() => go(vulnImageHref(envId ?? "", i.id))}>
                        <BugIcon />
                        Vulnerabilities: <span className="truncate font-mono text-xs">{imageDisplayName(i)}</span>
                      </CommandItem>
                    ))}
                </CommandGroup>
              )}
              {search && canPosture && (
                <CommandGroup heading="Findings">
                  {findings.map((f) => (
                    <CommandItem key={f.id} value={`finding: ${f.ruleId} ${f.title} ${f.subject}`} onSelect={() => go(findingHref(envId ?? "", f.id))}>
                      <ShieldAlertIcon />
                      <span className="shrink-0 font-mono text-xs">{f.ruleId}</span>
                      <span className="truncate">{f.title}</span>
                      <CommandShortcut className="truncate font-mono">
                        {f.subject} · {SEVERITY_LABEL[f.severity]}
                        {f.status === "accepted" && " · accepted"}
                      </CommandShortcut>
                    </CommandItem>
                  ))}
                  {RULES.map((r) => (
                    <CommandItem key={`rule-${r.id}`} value={`rule: ${r.id} ${r.title}`} onSelect={() => go(`/env/${envId}/posture?rule=${r.id}&status=any`)}>
                      <ShieldIcon />
                      Rule: <span className="shrink-0 font-mono text-xs">{r.id}</span>
                      <span className="truncate">{r.title}</span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
              {/* Only while searching, so the unfiltered list stays short. */}
              {search && (canLogs || canExec) && containers.length > 0 && (
                <CommandGroup heading="Logs and terminals">
                  {containers.flatMap((c) => [
                    canLogs && (
                      <CommandItem
                        key={`logs-${c.id}`}
                        value={`logs: ${c.name} ${c.id.slice(0, 12)}`}
                        onSelect={() => go(`/env/${envId}/containers/${c.id}?tab=logs`)}
                      >
                        <ScrollIcon />
                        Logs: <span className="truncate font-mono text-xs">{c.name}</span>
                      </CommandItem>
                    ),
                    canTerminal(c) && (
                      <CommandItem
                        key={`terminal-${c.id}`}
                        value={`terminal: ${c.name} ${c.id.slice(0, 12)}`}
                        onSelect={() => go(`/env/${envId}/containers/${c.id}?tab=terminal`)}
                      >
                        <TerminalSquareIcon />
                        Terminal: <span className="truncate font-mono text-xs">{c.name}</span>
                      </CommandItem>
                    ),
                  ])}
                </CommandGroup>
              )}
            </>
          )}
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
