"use client";

import type { ComposeCheckResult, StackDetail, StackJob, StackJobKind } from "@bulkhead/shared";
import { Button } from "@bulkhead/ui/components/button";
import { Checkbox } from "@bulkhead/ui/components/checkbox";
import { ConfirmDestructiveDialog } from "@bulkhead/ui/components/confirm-destructive-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@bulkhead/ui/components/dropdown-menu";
import { Field, FieldLabel } from "@bulkhead/ui/components/field";
import { Spinner } from "@bulkhead/ui/components/spinner";
import { toast } from "@bulkhead/ui/components/toast";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDownToLineIcon, ChevronDownIcon, PlayIcon, RocketIcon, RotateCwIcon, SquareIcon, Trash2Icon, PowerIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ApiRequestError } from "@/lib/api/errors";
import { PreDeployDialog } from "@/components/posture/compose-findings";
import { useCan } from "@/lib/permissions";
import { postureApi } from "@/lib/posture";
import { JOB_LABEL, stackApi, stackKeys, type StackJobAction } from "@/lib/stacks";

/** Operations that stop or recreate Bulkhead when its own container is in the stack. */
const SELF_GUARDED: ReadonlySet<StackJobKind> = new Set(["deploy", "redeploy", "stop", "down"]);

/** Deploy and redeploy run the compose rules first (warn-only). */
const CHECKED: ReadonlySet<StackJobKind> = new Set(["deploy", "redeploy"]);

type Dialog =
  | { kind: "check"; action: StackJobAction; result: ComposeCheckResult | null; error: string | null }
  | { kind: "self"; action: StackJobAction; acknowledged: number | undefined }
  | { kind: "down" }
  | { kind: "delete" }
  | null;

export interface StackActions {
  /**
   * Start a job. Deploy and redeploy show the pre-deploy check first when it
   * finds anything; a typed confirmation follows when Bulkhead itself would be stopped.
   */
  start: (action: StackJobAction) => void;
  down: () => void;
  remove: () => void;
  busy: boolean;
  /** Dialogs; render once. */
  element: React.ReactNode;
}

function errorMessage(error: unknown) {
  return error instanceof ApiRequestError ? error.message : "Something went wrong";
}

/** Runs stack operations and owns their confirm dialogs. `onStarted` gets the new job. */
export function useStackActions(envId: string, stack: StackDetail, onStarted: (job: StackJob) => void): StackActions {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [removeVolumes, setRemoveVolumes] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const running = stack.lastJob?.status === "running";

  function started(job: StackJob) {
    queryClient.setQueryData<StackDetail>(stackKeys.detail(envId, stack.id), (s) => (s ? { ...s, lastJob: job } : s));
    void queryClient.invalidateQueries({ queryKey: stackKeys.all(envId) });
    onStarted(job);
  }

  async function run(action: StackJobAction, force: boolean, acknowledged?: number) {
    setRequesting(true);
    try {
      started(await stackApi.run(envId, stack.id, action, force, acknowledged));
    } finally {
      setRequesting(false);
    }
  }

  function failed(action: StackJobAction, error: unknown) {
    // The file or the images changed between the check and the deploy: show the new findings.
    if (CHECKED.has(action) && error instanceof ApiRequestError && error.status === 409 && error.message.includes("pre-deploy check")) {
      void check(action);
      return;
    }
    toast.add({ type: "error", title: `${JOB_LABEL[action]} didn't start`, description: errorMessage(error) });
  }

  /** After the check: the self guard, then the job. */
  function proceed(action: StackJobAction, acknowledged: number | undefined) {
    if (stack.containsSelf && SELF_GUARDED.has(action)) {
      setDialog({ kind: "self", action, acknowledged });
      return;
    }
    setDialog(null);
    run(action, false, acknowledged).catch((error: unknown) => failed(action, error));
  }

  async function check(action: StackJobAction) {
    setRequesting(true);
    try {
      const result = await postureApi.checkStack(envId, stack.id);
      if (result.findings.length === 0) {
        proceed(action, 0);
        return;
      }
      setDialog({ kind: "check", action, result, error: null });
    } catch (error) {
      setDialog({ kind: "check", action, result: null, error: errorMessage(error) });
    } finally {
      setRequesting(false);
    }
  }

  function start(action: StackJobAction) {
    if (CHECKED.has(action)) {
      void check(action);
      return;
    }
    proceed(action, undefined);
  }

  const element = (
    <>
      {dialog?.kind === "check" && (
        <PreDeployDialog
          title={`${JOB_LABEL[dialog.action]} ${stack.name}: pre-deploy check`}
          result={dialog.result}
          error={dialog.error}
          actionLabel={JOB_LABEL[dialog.action]}
          onCancel={() => setDialog(null)}
          onDeploy={(acknowledged) => proceed(dialog.action, acknowledged)}
        />
      )}
      {dialog?.kind === "self" && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          title={`${JOB_LABEL[dialog.action]} the stack running Bulkhead?`}
          description="This stack contains the container running this dashboard. It will be stopped or recreated, and you will lose access until it comes back, or for good if it doesn't."
          confirmName={stack.name}
          actionLabel={`${JOB_LABEL[dialog.action]} anyway`}
          onConfirm={() => run(dialog.action, true, dialog.acknowledged)}
        />
      )}
      {dialog?.kind === "down" && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setDialog(null);
              setRemoveVolumes(false);
            }
          }}
          title={`Bring ${stack.name} down?`}
          description={
            <>
              Its containers and networks are removed. The stack and its compose file stay in Bulkhead, so you can deploy it again.{" "}
              {removeVolumes ? "Its volumes are deleted too, with their data." : "Its volumes are kept."}
              {stack.containsSelf && " This stack runs Bulkhead itself: you will lose access to this dashboard."}
            </>
          }
          confirmName={stack.name}
          actionLabel="Bring down"
          onConfirm={async (confirmName) => {
            started(await stackApi.down(envId, stack.id, { confirmName, removeVolumes, force: stack.containsSelf || undefined }));
            setRemoveVolumes(false);
          }}
        >
          <Field orientation="horizontal">
            <Checkbox id="down-volumes" checked={removeVolumes} onCheckedChange={(v) => setRemoveVolumes(v === true)} />
            <FieldLabel htmlFor="down-volumes" className="font-normal">
              Also delete its volumes and their data
            </FieldLabel>
          </Field>
        </ConfirmDestructiveDialog>
      )}
      {dialog?.kind === "delete" && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          title={`Delete ${stack.name}?`}
          description="The stack, its compose file and its .env are deleted from Bulkhead. It has no containers, so nothing on the host changes. Its audit history is kept."
          confirmName={stack.name}
          actionLabel="Delete stack"
          onConfirm={async (confirmName) => {
            await stackApi.remove(envId, stack.id, confirmName);
            toast.add({ type: "success", title: `${stack.name} deleted` });
            queryClient.removeQueries({ queryKey: stackKeys.detail(envId, stack.id) });
            void queryClient.invalidateQueries({ queryKey: stackKeys.list(envId) });
            router.push(`/env/${envId}/stacks`);
          }}
        />
      )}
    </>
  );

  return {
    start,
    down: () => setDialog({ kind: "down" }),
    remove: () => setDialog({ kind: "delete" }),
    busy: requesting || running,
    element,
  };
}

/** Header buttons: Deploy (admins) and the rest in a menu, each gated by permission and state. */
export function StackActionBar({ envId, stack, actions }: { envId: string; stack: StackDetail; actions: StackActions }) {
  const canOperate = useCan("stacks:operate", envId);
  const canManage = useCan("stacks:manage", envId);
  const deployed = stack.deployedAt !== null;
  const hasContainers = stack.containers.total > 0;
  const { busy } = actions;
  if (!canOperate) return null;

  // Operators may only re-run the file an admin already deployed.
  const redeployBlocked = !deployed ? "Deploy it first" : stack.changedSinceDeploy ? "The file changed: an admin deploys changes" : null;

  return (
    <div className="flex items-center gap-2">
      {canManage && (
        <Button size="sm" onClick={() => actions.start("deploy")} disabled={busy}>
          {busy ? <Spinner data-icon="inline-start" /> : <RocketIcon data-icon="inline-start" />}
          Deploy
        </Button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="secondary" size="sm" />}>
          Actions
          <ChevronDownIcon data-icon="inline-end" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuGroup>
            <DropdownMenuItem disabled={busy || redeployBlocked !== null} onClick={() => actions.start("redeploy")}>
              <RotateCwIcon />
              <span className="flex-1">Redeploy</span>
              {redeployBlocked && <span className="text-xs text-muted-foreground">{redeployBlocked}</span>}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={busy} onClick={() => actions.start("pull")}>
              <ArrowDownToLineIcon />
              Pull images
            </DropdownMenuItem>
            <DropdownMenuItem disabled={busy || !hasContainers || stack.status === "running"} onClick={() => actions.start("start")}>
              <PlayIcon />
              Start
            </DropdownMenuItem>
            <DropdownMenuItem disabled={busy || stack.containers.running === 0} onClick={() => actions.start("stop")}>
              <SquareIcon />
              Stop
            </DropdownMenuItem>
          </DropdownMenuGroup>
          {canManage && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuItem variant="destructive" disabled={busy || !hasContainers} onClick={actions.down}>
                  <PowerIcon />
                  Bring down…
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" disabled={busy || hasContainers} onClick={actions.remove}>
                  <Trash2Icon />
                  <span className="flex-1">Delete stack…</span>
                  {hasContainers && <span className="text-xs text-muted-foreground">Bring it down first</span>}
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
