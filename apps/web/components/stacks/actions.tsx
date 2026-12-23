"use client";

import type { ComposeCheckResult, StackDetail, StackJob, StackJobKind } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Checkbox } from "@rampart/ui/components/checkbox";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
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
import { Spinner } from "@rampart/ui/components/spinner";
import { toast } from "@rampart/ui/components/toast";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDownToLineIcon, ChevronDownIcon, PlayIcon, RocketIcon, RotateCwIcon, SquareIcon, Trash2Icon, PowerIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ApiRequestError } from "@/lib/api/errors";
import { type DeployOverride, GateDialog } from "@/components/policies/gate-dialog";
import { READ_ONLY_AGENT_REASON, RECONNECTING_REASON, useCan, useHostBlocked } from "@/lib/permissions";
import { policyKeys } from "@/lib/policies";
import { postureApi } from "@/lib/posture";
import { JOB_LABEL, stackApi, stackKeys, type StackJobAction } from "@/lib/stacks";
import { reportError } from "@/lib/report-error";

/** Operations that stop or recreate Rampart when its own container is in the stack. */
const SELF_GUARDED: ReadonlySet<StackJobKind> = new Set(["deploy", "redeploy", "stop", "down"]);

/** Deploy and redeploy run the policy gate first. */
const CHECKED: ReadonlySet<StackJobKind> = new Set(["deploy", "redeploy"]);

type Dialog =
  | { kind: "check"; action: StackJobAction; result: ComposeCheckResult | null; error: string | null; notice: string | null }
  | { kind: "self"; action: StackJobAction; acknowledged: number | undefined; override: DeployOverride | undefined }
  | { kind: "down" }
  | { kind: "delete" }
  | null;

export interface StackActions {
  /**
   * Start a job. Deploy and redeploy show the pre-deploy check first when it
   * finds anything; a typed confirmation follows when Rampart itself would be stopped.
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

  async function run(action: StackJobAction, force: boolean, acknowledged?: number, override?: DeployOverride) {
    setRequesting(true);
    try {
      started(await stackApi.run(envId, stack.id, action, { force, acknowledgedFindings: acknowledged, override }));
    } finally {
      setRequesting(false);
    }
  }

  function failed(action: StackJobAction, error: unknown) {
    // The file, the images, the policy or an acceptance changed since the check: show the gate again.
    if (CHECKED.has(action) && error instanceof ApiRequestError && error.status === 409 && (error.code === "policy_blocked" || error.message.includes("pre-deploy check"))) {
      void check(action, { notice: error.message, show: true });
      return;
    }
    reportError(`${JOB_LABEL[action]} didn't start`, error, errorMessage(error));
  }

  /** After the check: the self guard, then the job. */
  function proceed(action: StackJobAction, acknowledged: number | undefined, override?: DeployOverride) {
    if (stack.containsSelf && SELF_GUARDED.has(action)) {
      setDialog({ kind: "self", action, acknowledged, override });
      return;
    }
    setDialog(null);
    run(action, false, acknowledged, override)
      .then(() => {
        if (override) void queryClient.invalidateQueries({ queryKey: policyKeys.stack(envId, stack.id) });
      })
      .catch((error: unknown) => failed(action, error));
  }

  /** Run the gate. Nothing to show (no blocking or warning item): go straight on, unless `show`. */
  async function check(action: StackJobAction, opts: { notice?: string; show?: boolean } = {}) {
    setRequesting(true);
    try {
      const result = await postureApi.checkStack(envId, stack.id);
      const { counts } = result.gate;
      if (!opts.show && counts.blocking + counts.warning === 0) {
        proceed(action, 0);
        return;
      }
      setDialog({ kind: "check", action, result, error: null, notice: opts.notice ?? null });
    } catch (error) {
      setDialog({ kind: "check", action, result: null, error: errorMessage(error), notice: null });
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
        <GateDialog
          // A fresh check (after an acceptance) resets the override form.
          key={dialog.result ? dialog.result.gate.items.map((i) => `${i.key}=${i.status}`).join() : "pending"}
          envId={envId}
          stackId={stack.id}
          title={`${JOB_LABEL[dialog.action]} ${stack.name}: policy check`}
          result={dialog.result}
          error={dialog.error}
          notice={dialog.notice}
          actionLabel={JOB_LABEL[dialog.action]}
          onCancel={() => setDialog(null)}
          onDeploy={(acknowledged, override) => proceed(dialog.action, acknowledged, override)}
          onRecheck={() => check(dialog.action, { show: true })}
        />
      )}
      {dialog?.kind === "self" && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          title={`${JOB_LABEL[dialog.action]} the stack running Rampart?`}
          description="This stack contains the container running this dashboard. It will be stopped or recreated, and you will lose access until it comes back, or for good if it doesn't."
          confirmName={stack.name}
          actionLabel={`${JOB_LABEL[dialog.action]} anyway`}
          onConfirm={() => run(dialog.action, true, dialog.acknowledged, dialog.override)}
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
              Its containers and networks are removed. The stack and its compose file stay in Rampart, so you can deploy it again.{" "}
              {removeVolumes ? "Its volumes are deleted too, with their data." : "Its volumes are kept."}
              {stack.containsSelf && " This stack runs Rampart itself: you will lose access to this dashboard."}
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
          description="The stack, its compose file and its .env are deleted from Rampart. It has no containers, so nothing on the host changes. Its audit history is kept."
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
  // Every compose job changes the host: off on a read-only agent (editing the file is fine) and during an outage.
  const blocked = useHostBlocked(envId);
  const deployed = stack.deployedAt !== null;
  const hasContainers = stack.containers.total > 0;
  const busy = actions.busy || blocked !== null;
  if (!canOperate) return null;

  // Operators may only re-run the file an admin already deployed.
  const redeployBlocked = !deployed ? "Deploy it first" : stack.changedSinceDeploy ? "The file changed: an admin deploys changes" : null;

  return (
    <div className="flex items-center gap-2">
      {/* An outage has its own strip above the page. */}
      {blocked === READ_ONLY_AGENT_REASON && <span className="text-xs text-muted-foreground">{blocked}</span>}
      {canManage && (
        <Button size="sm" onClick={() => actions.start("deploy")} disabled={busy} title={blocked ?? undefined}>
          {actions.busy ? <Spinner data-icon="inline-start" /> : <RocketIcon data-icon="inline-start" />}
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
            {/* Said in the menu too: a tooltip never shows on touch or to the keyboard. */}
            {blocked && <DropdownMenuLabel>{blocked}</DropdownMenuLabel>}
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
                <DropdownMenuItem variant="destructive" disabled={actions.busy || hasContainers || blocked === RECONNECTING_REASON} onClick={actions.remove}>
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
