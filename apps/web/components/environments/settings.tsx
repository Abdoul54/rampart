"use client";

import type { EnvironmentView } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@rampart/ui/components/dropdown-menu";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@rampart/ui/components/empty";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDownIcon, PencilIcon, PlusIcon, RadioTowerIcon, ServerIcon, Trash2Icon } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { AddAgentDialog } from "@/components/agents/add-agent-dialog";
import { AgentDialog } from "@/components/agents/agent-dialog";
import { RelativeTime } from "@/components/relative-time";
import { PageHeader } from "@/components/shell/page-header";
import { AGENT_MODE_LABEL } from "@/lib/agents";
import { environmentApi, environmentKeys, environmentsQuery } from "@/lib/environments";
import { ConnectionError } from "./connection-error";
import { EnvironmentFormDialog } from "./environment-form-dialog";
import { EnvironmentStatusLabel } from "./status";

type Dialog =
  | { kind: "add" }
  | { kind: "add-agent" }
  | { kind: "agent"; env: EnvironmentView }
  | { kind: "edit"; env: EnvironmentView }
  | { kind: "delete"; env: EnvironmentView }
  | null;

/** Add a Docker endpoint, or an agent on another host. */
function AddMenu({ onPick, size = "sm" }: { onPick: (kind: "add" | "add-agent") => void; size?: "sm" | "default" }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size={size} />}>
        <PlusIcon data-icon="inline-start" />
        Add environment
        <ChevronDownIcon data-icon="inline-end" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-60">
        <DropdownMenuItem onClick={() => onPick("add")}>
          <ServerIcon />
          <span className="flex flex-col">
            Docker socket or proxy
            <span className="text-xs text-muted-foreground">This host, or a socket proxy</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => onPick("add-agent")}>
          <RadioTowerIcon />
          <span className="flex flex-col">
            Agent
            <span className="text-xs text-muted-foreground">Another host: it dials out to Rampart</span>
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** An agent environment's row: what its agent reports instead of the (internal) endpoint. */
function AgentSummary({ env }: { env: EnvironmentView }) {
  const agent = env.agent;
  if (!agent) return null;
  const parts =
    agent.state === "pending"
      ? ["Agent, waiting for enrollment"]
      : agent.state === "revoked"
        ? ["Agent, revoked"]
        : ["Agent", agent.mode ? AGENT_MODE_LABEL[agent.mode].toLowerCase() : null, agent.version].filter(Boolean);
  return (
    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
      {parts.join(" · ")}
      {agent.hostname && (
        <>
          {" · "}
          <span className="font-mono">{agent.hostname}</span>
        </>
      )}
    </span>
  );
}

export function EnvironmentSettings({ initial }: { initial: EnvironmentView[] }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: environments } = useQuery({ ...environmentsQuery(), initialData: initial });
  const [dialog, setDialog] = useState<Dialog>(null);
  const params = useSearchParams();
  const pathname = usePathname();
  const addParam = params.get("add");
  const agentParam = params.get("agent");

  // ⌘K opens these by URL (?add=agent, ?agent=<envId>): the URL drives them, no effect to race the
  // navigation. Closing hides it at once, then drops the parameter.
  const urlKey = addParam === "agent" ? "add" : agentParam ? `agent:${agentParam}` : null;
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (!urlKey && dismissed) setDismissed(null);
  const fromUrl = urlKey && urlKey !== dismissed ? urlKey : null;
  const urlAgentEnv = fromUrl?.startsWith("agent:") ? environments.find((e) => e.id === agentParam && e.type === "agent") : undefined;
  const closeUrlDialog = () => {
    setDismissed(urlKey);
    router.replace(pathname, { scroll: false });
  };

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: environmentKeys.all });
    router.refresh(); // server components (sidebar, redirects) see the change too
  };

  return (
    <>
      <PageHeader title="Environments">
        <AddMenu onPick={(kind) => setDialog({ kind })} />
      </PageHeader>

      {environments.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ServerIcon />
              </EmptyMedia>
              <EmptyTitle>No environments yet</EmptyTitle>
              <EmptyDescription>
                Add the Docker Engine Rampart should manage: this server&apos;s own, a socket proxy, or another
                host through an agent.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <AddMenu onPick={(kind) => setDialog({ kind })} />
            </EmptyContent>
          </Empty>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          <div className="flex h-8 items-center bg-group-header px-4 text-xs font-medium text-muted-foreground">
            {environments.length} {environments.length === 1 ? "environment" : "environments"}
          </div>
          <ul>
            {environments.map((env) => (
              <li key={env.id} className="border-b border-border">
                <div className="flex min-h-10 touch:min-h-11 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-1.5 text-sm md:flex-nowrap md:py-0">
                  <Link href={`/env/${env.id}`} className="w-40 shrink-0 truncate font-mono text-xs text-foreground hover:underline max-md:w-auto max-md:flex-1">
                    {env.name}
                  </Link>
                  {env.type === "agent" ? (
                    <AgentSummary env={env} />
                  ) : (
                    <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground max-md:hidden">{env.endpoint}</span>
                  )}
                  <EnvironmentStatusLabel status={env.status} className="w-36 shrink-0 max-md:w-auto" />
                  <span className="w-32 shrink-0 text-xs text-muted-foreground max-md:hidden">
                    Seen <RelativeTime iso={env.lastSeenAt} />
                  </span>
                  <div className="flex shrink-0 gap-1">
                    {env.type === "agent" ? (
                      <Button variant="ghost" size="icon-sm" aria-label={`Manage the agent of ${env.name}`} onClick={() => setDialog({ kind: "agent", env })}>
                        <RadioTowerIcon />
                      </Button>
                    ) : (
                      <Button variant="ghost" size="icon-sm" aria-label={`Edit ${env.name}`} onClick={() => setDialog({ kind: "edit", env })}>
                        <PencilIcon />
                      </Button>
                    )}
                    <Button variant="ghost" size="icon-sm" aria-label={`Delete ${env.name}`} onClick={() => setDialog({ kind: "delete", env })}>
                      <Trash2Icon />
                    </Button>
                  </div>
                </div>
                {env.status === "offline" && env.health?.error && (
                  <div className="px-4 pb-3">
                    <ConnectionError error={env.health.error} showHint />
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <EnvironmentFormDialog
        open={dialog?.kind === "add" || dialog?.kind === "edit"}
        onOpenChange={(open) => !open && setDialog(null)}
        {...(dialog?.kind === "edit" ? { environment: dialog.env } : {})}
        onSaved={() => void refresh()}
      />
      {dialog?.kind === "delete" && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          title={`Delete ${dialog.env.name}?`}
          description={
            dialog.env.type === "agent"
              ? "Rampart forgets this environment, closes its agent's tunnel and removes any roles scoped to it. Its findings and scans go too, the waiting ones included. Nothing on the host changes: the agent keeps running and retrying until you remove it there (docker rm -f rampart-agent)."
              : "Rampart forgets this environment and removes any roles scoped to it. Nothing on the Docker host changes: containers, images and volumes stay as they are."
          }
          confirmName={dialog.env.name}
          actionLabel="Delete environment"
          onConfirm={async (typed) => {
            await environmentApi.remove(dialog.env.id, typed);
            await refresh();
          }}
        />
      )}
      <AddAgentDialog
        open={dialog?.kind === "add-agent" || fromUrl === "add"}
        onOpenChange={(open) => {
          if (open) return;
          setDialog(null);
          if (fromUrl === "add") closeUrlDialog();
        }}
        onCreated={() => void refresh()}
      />
      {urlAgentEnv && (
        <AgentDialog open env={urlAgentEnv} onOpenChange={(open) => !open && closeUrlDialog()} />
      )}
      {dialog?.kind === "agent" && (
        <AgentDialog
          open
          env={environments.find((e) => e.id === dialog.env.id) ?? dialog.env}
          onOpenChange={(open) => !open && setDialog(null)}
        />
      )}
    </>
  );
}
