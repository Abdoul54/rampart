"use client";

import type { ContainerAction, ContainerSummary } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Checkbox } from "@rampart/ui/components/checkbox";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { Spinner } from "@rampart/ui/components/spinner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@rampart/ui/components/dropdown-menu";
import { Field, FieldLabel } from "@rampart/ui/components/field";
import { toast } from "@rampart/ui/components/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@rampart/ui/components/tooltip";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ExternalLinkIcon,
  MoreHorizontalIcon,
  PlayIcon,
  RotateCwIcon,
  SquareIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";
import { useParams, usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { ApiRequestError } from "@/lib/api/errors";
import { ACTION_DONE, ACTION_LABEL, containerApi, containerKeys, isRunning } from "@/lib/containers";
import { environmentKeys, environmentsQuery } from "@/lib/environments";
import { READ_ONLY_AGENT_REASON, useHostChange } from "@/lib/permissions";
import { reportError } from "@/lib/report-error";

export type ActionTarget = Pick<ContainerSummary, "id" | "name" | "image" | "isSelf" | "isAgent" | "state">;

interface ContainerActions {
  envId: string;
  act: (container: ActionTarget, action: ContainerAction) => void;
  remove: (container: ActionTarget) => void;
  pending: (id: string) => boolean;
  /** The action on its way for this container, if any (its status label says so). */
  transit: (id: string) => ContainerAction | null;
}

const Ctx = createContext<ContainerActions | null>(null);

export function useContainerActions(): ContainerActions | null {
  return useContext(Ctx);
}

/** How long a finished action waits for the refreshed state before its label clears anyway. */
const REFRESH_CAP_MS = 8_000;

type Dialog =
  | { kind: "self"; container: ActionTarget; action: ContainerAction }
  | { kind: "agent"; container: ActionTarget; action: ContainerAction }
  | { kind: "kill"; container: ActionTarget }
  | { kind: "remove"; container: ActionTarget }
  | null;

/** What stopping an agent environment's own agent costs (the API asks for `force` too). */
export const agentDisconnectWarning = (envName: string) =>
  `This disconnects ${envName}. To reconnect you'll need access to that host (docker start rampart-agent).`;

/** Stop, restart or kill the agent an environment runs through: a dedicated confirmation. */
function AgentActionDialog({
  envName,
  container,
  action,
  onOpenChange,
  onConfirm,
}: {
  envName: string;
  container: ActionTarget;
  action: ContainerAction;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  return (
    <Dialog open onOpenChange={(open) => !pending && onOpenChange(open)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {ACTION_LABEL[action]} the agent of {envName}?
          </DialogTitle>
          <DialogDescription>
            <span className="font-mono">{container.name}</span> is the agent Rampart reaches {envName} through. {agentDisconnectWarning(envName)}
            {action === "restart" && " A restart normally reconnects by itself within seconds."}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={pending}
            onClick={async () => {
              setPending(true);
              try {
                await onConfirm();
                onOpenChange(false);
              } catch {
                setPending(false);
              }
            }}
          >
            {pending && <Spinner data-icon="inline-start" />}
            {ACTION_LABEL[action]} agent
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Kill gives a container no time to finish: asked first, without typing (it can be started again). */
function KillDialog({ container, onClose, onConfirm }: { container: ActionTarget; onClose: () => void; onConfirm: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Kill {container.name}?</DialogTitle>
          <DialogDescription>
            It ends at once, in the middle of whatever it&apos;s doing: anything it hasn&apos;t written to disk yet is lost. Stop asks it to finish first, and only
            kills it after 10 seconds.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={onConfirm}>
            Kill container
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Runs container actions for the environment in the URL; owns the confirm dialogs. */
export function ContainerActionsProvider({ children }: { children: React.ReactNode }) {
  const { envId } = useParams<{ envId?: string }>();
  const pathname = usePathname();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [inFlight, setInFlight] = useState<ReadonlyMap<string, ContainerAction>>(new Map());
  const [dialog, setDialog] = useState<Dialog>(null);
  const [force, setForce] = useState(false);
  const [removeVolumes, setRemoveVolumes] = useState(false);
  const { data: environments } = useQuery({ ...environmentsQuery(), enabled: Boolean(envId) });
  const envName = environments?.find((e) => e.id === envId)?.name ?? "this environment";

  // Resolves once the lists and the detail show Docker's answer, or after
  // REFRESH_CAP_MS when the API is slow to say (the label must not stick).
  const refresh = useCallback(
    (env: string) =>
      Promise.race([
        queryClient.invalidateQueries({ queryKey: containerKeys.all(env) }).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, REFRESH_CAP_MS)),
      ]),
    [queryClient],
  );

  const perform = useCallback(
    async (env: string, container: ActionTarget, action: ContainerAction, withForce: boolean) => {
      setInFlight((m) => new Map(m).set(container.id, action));
      try {
        const result = await containerApi.act(env, container.id, action, withForce);
        if ("disconnected" in result && result.disconnected) {
          // The agent went down with its container: expected, and the environment shows offline.
          toast.add({
            type: "success",
            title: `${envName} disconnected`,
            description:
              action === "restart"
                ? "Its agent is restarting and reconnects in a few seconds."
                : "Its agent stopped. Start it again on that host: docker start rampart-agent",
          });
          void queryClient.invalidateQueries({ queryKey: environmentKeys.all });
        } else {
          toast.add({
            type: "success",
            title: result.changed ? `${container.name} ${ACTION_DONE[action]}` : `${container.name}: nothing to do`,
          });
        }
      } catch (error) {
        reportError(`Couldn't ${action} ${container.name}`, error, error instanceof ApiRequestError ? undefined : "The request failed.");
        if (withForce) throw error;
      } finally {
        // "Stopping…" holds until the new state is on screen: clearing it
        // first would flash the old "Running" back for a moment.
        await refresh(env);
        setInFlight((m) => {
          const next = new Map(m);
          next.delete(container.id);
          return next;
        });
      }
    },
    [refresh, envName, queryClient],
  );

  const value = useMemo<ContainerActions | null>(() => {
    if (!envId) return null;
    return {
      envId,
      pending: (id) => inFlight.has(id),
      transit: (id) => inFlight.get(id) ?? null,
      act: (container, action) => {
        if (container.isSelf && action !== "start") setDialog({ kind: "self", container, action });
        else if (container.isAgent && action !== "start") setDialog({ kind: "agent", container, action });
        else if (action === "kill") setDialog({ kind: "kill", container });
        else void perform(envId, container, action, false);
      },
      remove: (container) => {
        setForce(false);
        setRemoveVolumes(false);
        setDialog({ kind: "remove", container });
      },
    };
  }, [envId, inFlight, perform]);

  return (
    <Ctx.Provider value={value}>
      {children}
      {envId && dialog?.kind === "self" && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          title={`${ACTION_LABEL[dialog.action]} Rampart itself?`}
          description="This is the container running this dashboard. You will lose access until it comes back, or for good if it doesn't."
          confirmName={dialog.container.name}
          actionLabel={`${ACTION_LABEL[dialog.action]} anyway`}
          onConfirm={() => perform(envId, dialog.container, dialog.action, true)}
        />
      )}
      {envId && dialog?.kind === "kill" && (
        <KillDialog
          container={dialog.container}
          onClose={() => setDialog(null)}
          onConfirm={() => {
            setDialog(null);
            void perform(envId, dialog.container, "kill", false);
          }}
        />
      )}
      {envId && dialog?.kind === "agent" && (
        <AgentActionDialog
          envName={envName}
          container={dialog.container}
          action={dialog.action}
          onOpenChange={(open) => !open && setDialog(null)}
          onConfirm={() => perform(envId, dialog.container, dialog.action, true)}
        />
      )}
      {envId && dialog?.kind === "remove" && dialog.container.isAgent && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          title={`Remove the agent of ${envName}?`}
          description={
            <>
              <span className="font-mono">{dialog.container.name}</span> is the agent Rampart reaches {envName} through. Removing it
              disconnects {envName}. To reconnect you&apos;ll need access to that host to run the agent again (its key stays in the
              rampart-agent volume). Type the environment&apos;s name to confirm.
            </>
          }
          confirmName={envName}
          actionLabel="Remove agent"
          onConfirm={async (typed) => {
            const target = dialog.container;
            await containerApi.remove(envId, target.id, { confirmName: typed, force: true });
            toast.add({ type: "success", title: `${envName} disconnected`, description: "Its agent was removed." });
            void queryClient.invalidateQueries({ queryKey: environmentKeys.all });
            await refresh(envId);
            if (pathname.includes(`/containers/${target.id}`)) router.push(`/env/${envId}/containers`);
          }}
        />
      )}
      {envId && dialog?.kind === "remove" && !dialog.container.isAgent && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          title={`Remove ${dialog.container.name}?`}
          description={
            <>
              The container is deleted. Its image stays.{" "}
              {removeVolumes
                ? "Its anonymous volumes are deleted too; named volumes are never touched."
                : "Its volumes are kept."}
            </>
          }
          confirmName={dialog.container.name}
          actionLabel="Remove container"
          onConfirm={async (typed) => {
            const target = dialog.container;
            await containerApi.remove(envId, target.id, {
              confirmName: typed,
              force: force || target.isSelf,
              removeVolumes,
            });
            toast.add({ type: "success", title: `${target.name} removed` });
            await refresh(envId);
            if (pathname.includes(`/containers/${target.id}`)) router.push(`/env/${envId}/containers`);
          }}
        >
          <div className="flex flex-col gap-2">
            <Field orientation="horizontal">
              <Checkbox id="remove-force" checked={force} onCheckedChange={(v) => setForce(v === true)} />
              <FieldLabel htmlFor="remove-force" className="font-normal">
                Force: stop it first if it&apos;s running
              </FieldLabel>
            </Field>
            <Field orientation="horizontal">
              <Checkbox id="remove-volumes" checked={removeVolumes} onCheckedChange={(v) => setRemoveVolumes(v === true)} />
              <FieldLabel htmlFor="remove-volumes" className="font-normal">
                Also delete its anonymous volumes
              </FieldLabel>
            </Field>
          </div>
        </ConfirmDestructiveDialog>
      )}
    </Ctx.Provider>
  );
}

/** A menu item that's disabled with an explanation (the role, or a read-only agent). */
function PermittedItem({
  allowed,
  reason,
  disabled,
  onClick,
  variant,
  children,
}: {
  allowed: boolean;
  reason: string | null;
  disabled?: boolean;
  onClick: () => void;
  variant?: "destructive";
  children: React.ReactNode;
}) {
  const item = (
    <DropdownMenuItem disabled={!allowed || disabled} onClick={onClick} {...(variant ? { variant } : {})}>
      {children}
    </DropdownMenuItem>
  );
  if (allowed || !reason) return item;
  return (
    <Tooltip>
      <TooltipTrigger render={<div />}>{item}</TooltipTrigger>
      <TooltipContent side="left">{reason}</TooltipContent>
    </Tooltip>
  );
}

export function ContainerActionsMenu({
  container,
  showOpen = true,
  trigger,
}: {
  container: ActionTarget;
  showOpen?: boolean;
  trigger?: React.ReactElement;
}) {
  const actions = useContainerActions();
  const router = useRouter();
  const envId = actions?.envId ?? null;
  const operate = useHostChange("containers:operate", envId);
  const manage = useHostChange("containers:manage", envId);
  if (!actions) return null;
  const running = isRunning(container);
  const busy = actions.pending(container.id);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          trigger ?? (
            <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${container.name}`} onClick={(e) => e.stopPropagation()} />
          )
        }
      >
        {trigger ? undefined : <MoreHorizontalIcon />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44" onClick={(e) => e.stopPropagation()}>
        {showOpen && (
          <>
            <DropdownMenuGroup>
              <DropdownMenuItem onClick={() => router.push(`/env/${actions.envId}/containers/${container.id}`)}>
                <ExternalLinkIcon />
                Open
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuGroup>
          {/* Said in the menu too: a tooltip never shows on touch or to the keyboard. */}
          {operate.reason && <DropdownMenuLabel>{operate.reason}</DropdownMenuLabel>}
          <PermittedItem allowed={operate.allowed} reason={operate.reason} disabled={running || busy} onClick={() => actions.act(container, "start")}>
            <PlayIcon />
            Start
          </PermittedItem>
          <PermittedItem allowed={operate.allowed} reason={operate.reason} disabled={!running || busy} onClick={() => actions.act(container, "stop")}>
            <SquareIcon />
            Stop
          </PermittedItem>
          <PermittedItem allowed={operate.allowed} reason={operate.reason} disabled={!running || busy} onClick={() => actions.act(container, "restart")}>
            <RotateCwIcon />
            Restart
          </PermittedItem>
          <PermittedItem allowed={operate.allowed} reason={operate.reason} disabled={!running || busy} onClick={() => actions.act(container, "kill")}>
            <ZapIcon />
            Kill…
          </PermittedItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <PermittedItem allowed={manage.allowed} reason={manage.reason} disabled={busy} variant="destructive" onClick={() => actions.remove(container)}>
            <Trash2Icon />
            Remove…
          </PermittedItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
