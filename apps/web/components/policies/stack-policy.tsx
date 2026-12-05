"use client";

import type { PolicyOverrideView, StackDetail, StackPolicyState } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldAlertIcon } from "lucide-react";
import { useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { useCan } from "@/lib/permissions";
import { policiesQuery, policyApi, policyKeys, policyLabel } from "@/lib/policies";
import { stackKeys } from "@/lib/stacks";
import { AssignPolicyDialog, FOLLOW } from "./assign-dialog";

function Banner({ children }: { children: React.ReactNode }) {
  return (
    <div role="status" className="flex items-start gap-2 border-b border-border bg-group-header px-4 py-2 text-xs text-foreground">
      <ShieldAlertIcon aria-hidden="true" className="mt-px size-3.5 shrink-0" />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

const Who = ({ o }: { o: PolicyOverrideView }) => (
  <>
    {o.by?.name ?? "a deleted user"}, <RelativeTime iso={o.at} />
  </>
);

/**
 * What's in force past the policy: a break-glass deploy (until the next
 * clean deploy) and a stack policy weaker than the environment's (until it's
 * removed, or one of the two policies changes).
 */
export function StackPolicyBanners({ state }: { state: StackPolicyState }) {
  const { deployOverride: d, policyOverride: p } = state;
  return (
    <>
      {d && (
        <Banner>
          <span className="font-medium">Deployed past policy {d.policyName}</span> by <Who o={d} />, with {d.items.length} blocking item{d.items.length === 1 ? "" : "s"}:{" "}
          <q className="break-words">{d.reason}</q> <span className="text-muted-foreground">Shown until a deploy passes the policy.</span>
        </Banner>
      )}
      {p && (
        <Banner>
          <span className="font-medium">
            Policy {p.policyName} is weaker than the environment&apos;s {p.referencePolicyName}
          </span>
          , set by <Who o={p} />: <q className="break-words">{p.reason}</q>{" "}
          <span className="text-muted-foreground">Shown until the stack uses a policy at least as strict.</span>
        </Banner>
      )}
      {state.needsReason && state.stackPolicy && (
        <Banner>
          <span className="font-medium">
            This stack&apos;s policy {state.stackPolicy.name} is weaker than the environment&apos;s {state.environmentPolicy.name}
          </span>
          , and its reason no longer applies (one of the policies changed since). {state.environmentPolicy.name} gates deploys until an admin gives a new reason.
        </Banner>
      )}
    </>
  );
}

/** "Policy strict · block" in the stack's summary strip, with Change… for admins. */
export function StackPolicyControl({ envId, stack }: { envId: string; stack: StackDetail }) {
  const queryClient = useQueryClient();
  const canAssign = useCan("policies:assign", envId);
  const [open, setOpen] = useState(false);
  const { data: policies } = useQuery({ ...policiesQuery(), enabled: open });
  const state = stack.policyState;
  const envSpec = policies?.find((p) => p.id === state.environmentPolicy.id)?.spec ?? null;

  return (
    <>
      <span className="flex items-center gap-1">
        policy <span className="font-mono text-foreground">{policyLabel(state.effective)}</span>
        {state.stackPolicy ? (state.needsReason ? " (environment's: the stack's needs a new reason)" : " (stack)") : " (environment)"}
        {canAssign && (
          <Button variant="link" size="xs" className="h-auto px-1 text-xs" onClick={() => setOpen(true)}>
            Change…
          </Button>
        )}
      </span>
      {open && (
        <AssignPolicyDialog
          title={`Policy for ${stack.name}`}
          description={
            <>
              Deploys of this stack are gated by this policy instead of the environment&apos;s ({state.environmentPolicy.name}). One weaker than the
              environment&apos;s needs a reason, and is shown on the stack.
            </>
          }
          initial={state.stackPolicy?.id ?? FOLLOW}
          allowSame={state.needsReason}
          reference={envSpec}
          referenceName={state.environmentPolicy.name}
          follow={{ label: `Follow the environment (${policyLabel(state.environmentPolicy)})` }}
          onAssign={async (policyId, reason) => {
            const next = await policyApi.assignStack(envId, stack.id, policyId, reason);
            queryClient.setQueryData<StackDetail>(stackKeys.detail(envId, stack.id), (s) => (s ? { ...s, policyState: next } : s));
            void queryClient.invalidateQueries({ queryKey: stackKeys.all(envId) });
            void queryClient.invalidateQueries({ queryKey: policyKeys.all });
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
