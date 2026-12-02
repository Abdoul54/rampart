"use client";

import type { ContainerAction, ContainerSummary } from "@bulkhead/shared";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@bulkhead/ui/components/command";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BoxIcon,
  ArrowDownToLineIcon,
  DatabaseIcon,
  ExternalLinkIcon,
  LayersIcon,
  NetworkIcon,
  PackageIcon,
  LayoutGridIcon,
  PlayIcon,
  RotateCwIcon,
  ScrollTextIcon,
  ShieldCheckIcon,
  ServerIcon,
  SettingsIcon,
  SquareIcon,
  Trash2Icon,
  ScrollIcon,
  RocketIcon,
  TerminalSquareIcon,
} from "lucide-react";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useContainerActions } from "@/components/containers/actions";
import { StatusDot } from "@/components/environments/status";
import { toast } from "@bulkhead/ui/components/toast";
import { verifyAudit } from "@/lib/audit";
import { containersQuery, isRunning } from "@/lib/containers";
import { environmentsQuery } from "@/lib/environments";
import { REQUIRED_ROLE, useCan, useMe } from "@/lib/permissions";
import { stackApi, stackKeys, stacksQuery } from "@/lib/stacks";
import { imagesQuery, networksQuery, volumesQuery } from "@/lib/resources";
import { imageDisplayName } from "@bulkhead/shared";

export const OPEN_PALETTE_EVENT = "bulkhead:open-palette";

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
  const canOperate = useCan("containers:operate", envId ?? null);
  const canManage = useCan("containers:manage", envId ?? null);
  const canLogs = useCan("containers:logs", envId ?? null);
  const canExec = useCan("containers:exec", envId ?? null);
  const canTerminal = (c: ContainerSummary) => canExec && isRunning(c) && !c.isSelf;
  const canManageEnvs = me.permissions.includes("environments:manage");
  const canReadAudit = me.permissions.includes("audit:read");
  const canReadStacks = useCan("stacks:read", envId ?? null);
  const canManageStacks = useCan("stacks:manage", envId ?? null);
  const queryClient = useQueryClient();
  const canReadResources = useCan("resources:read", envId ?? null);
  const canPull = useCan("images:pull", envId ?? null);
  const canManageResources = useCan("resources:manage", envId ?? null);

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

  /** Deploy from the palette, then follow its output. Stacks running Bulkhead itself need the detail page's confirm. */
  async function deployStack(stackId: string, name: string) {
    setOpenState(false);
    if (!envId) return;
    try {
      await stackApi.run(envId, stackId, "deploy");
      void queryClient.invalidateQueries({ queryKey: stackKeys.all(envId) });
      router.push(`/env/${envId}/stacks/${stackId}?tab=output`);
    } catch (error) {
      toast.add({ type: "error", title: `Deploy of ${name} didn't start`, description: error instanceof Error ? error.message : undefined });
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
                {canManageEnvs && (
                  <CommandItem
                    value="settings environments"
                    onSelect={() => go("/settings/environments")}
                  >
                    <SettingsIcon />
                    Settings: Environments
                  </CommandItem>
                )}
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
                        <CommandItem key={`deploy-${st.id}`} value={`deploy ${st.name}`} onSelect={() => void deployStack(st.id, st.name)}>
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
