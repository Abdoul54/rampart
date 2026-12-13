"use client";

import type { ContainerAction, ContainerSummary, Permission } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Checkbox } from "@rampart/ui/components/checkbox";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@rampart/ui/components/dropdown-menu";
import { Field, FieldLabel } from "@rampart/ui/components/field";
import { toast } from "@rampart/ui/components/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@rampart/ui/components/tooltip";
import { useQueryClient } from "@tanstack/react-query";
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
import { REQUIRED_ROLE, useCan } from "@/lib/permissions";

export type ActionTarget = Pick<ContainerSummary, "id" | "name" | "image" | "isSelf" | "state">;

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

type Dialog = { kind: "self"; container: ActionTarget; action: ContainerAction } | { kind: "remove"; container: ActionTarget } | null;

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
        toast.add({
          type: "success",
          title: result.changed ? `${container.name} ${ACTION_DONE[action]}` : `${container.name}: nothing to do`,
        });
      } catch (error) {
        toast.add({
          type: "error",
          title: `Couldn't ${action} ${container.name}`,
          description: error instanceof ApiRequestError ? error.message : "The request failed.",
        });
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
    [refresh],
  );

  const value = useMemo<ContainerActions | null>(() => {
    if (!envId) return null;
    return {
      envId,
      pending: (id) => inFlight.has(id),
      transit: (id) => inFlight.get(id) ?? null,
      act: (container, action) => {
        if (container.isSelf && action !== "start") setDialog({ kind: "self", container, action });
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
      {envId && dialog?.kind === "remove" && (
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

/** A menu item that's disabled with an explanation when the user lacks the permission. */
function PermittedItem({
  allowed,
  permission,
  disabled,
  onClick,
  variant,
  children,
}: {
  allowed: boolean;
  permission: Permission;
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
  if (allowed) return item;
  return (
    <Tooltip>
      <TooltipTrigger render={<div />}>{item}</TooltipTrigger>
      <TooltipContent side="left">Needs the {REQUIRED_ROLE[permission]} role</TooltipContent>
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
  const canOperate = useCan("containers:operate", envId);
  const canManage = useCan("containers:manage", envId);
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
          <PermittedItem allowed={canOperate} permission="containers:operate" disabled={running || busy} onClick={() => actions.act(container, "start")}>
            <PlayIcon />
            Start
          </PermittedItem>
          <PermittedItem allowed={canOperate} permission="containers:operate" disabled={!running || busy} onClick={() => actions.act(container, "stop")}>
            <SquareIcon />
            Stop
          </PermittedItem>
          <PermittedItem allowed={canOperate} permission="containers:operate" disabled={!running || busy} onClick={() => actions.act(container, "restart")}>
            <RotateCwIcon />
            Restart
          </PermittedItem>
          <PermittedItem allowed={canOperate} permission="containers:operate" disabled={!running || busy} onClick={() => actions.act(container, "kill")}>
            <ZapIcon />
            Kill
          </PermittedItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <PermittedItem allowed={canManage} permission="containers:manage" disabled={busy} variant="destructive" onClick={() => actions.remove(container)}>
            <Trash2Icon />
            Remove…
          </PermittedItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
