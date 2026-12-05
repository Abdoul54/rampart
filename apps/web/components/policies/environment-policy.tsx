"use client";

import { Button } from "@rampart/ui/components/button";
import { toast } from "@rampart/ui/components/toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { environmentQuery } from "@/lib/environments";
import { useCan } from "@/lib/permissions";
import { environmentPolicyQuery, policiesQuery, policyApi, policyKeys, policyLabel } from "@/lib/policies";
import { postureKeys } from "@/lib/posture";
import { stackKeys } from "@/lib/stacks";
import { AssignPolicyDialog } from "./assign-dialog";
import { DryRunPanel } from "./dry-run";

/** Change an environment's policy, with a dry run before switching. */
export function EnvironmentPolicyDialog({ envId, envName, currentId, onClose }: { envId: string; envName: string; currentId: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { data: policies } = useQuery(policiesQuery());
  const current = policies?.find((p) => p.id === currentId) ?? null;
  return (
    <AssignPolicyDialog
      title={`Policy for ${envName}`}
      description="Gates every deploy and redeploy in this environment (a stack can choose its own), and flags running containers that violate a block policy. Nothing running is stopped."
      initial={currentId}
      reference={current?.spec ?? null}
      referenceName={current?.name ?? currentId}
      onAssign={async (policyId, reason) => {
        const ref = await policyApi.assignEnvironment(envId, policyId ?? currentId, reason);
        toast.add({ type: "success", title: `${envName} now uses ${ref.name}` });
        void queryClient.invalidateQueries({ queryKey: policyKeys.all });
        void queryClient.invalidateQueries({ queryKey: postureKeys.all(envId) });
        void queryClient.invalidateQueries({ queryKey: stackKeys.all(envId) });
      }}
      onClose={onClose}
      extra={(policyId) => <DryRunPanel key={policyId} envId={envId} policy={{ policyId }} />}
    />
  );
}

/** "Policy strict · block" with Change… (environment admins), e.g. in the posture header. */
export function EnvironmentPolicyControl({ envId }: { envId: string }) {
  const canAssign = useCan("policies:assign", envId);
  const { data: policy } = useQuery(environmentPolicyQuery(envId));
  const { data: environment } = useQuery(environmentQuery(envId));
  const envName = environment?.name ?? "this environment";
  const [open, setOpen] = useState(false);
  if (!policy) return null;
  return (
    <span className="flex items-center gap-1 text-xs text-muted-foreground">
      Policy{" "}
      <Link href="/settings/policies" className="font-mono text-foreground underline decoration-primary underline-offset-4">
        {policyLabel(policy)}
      </Link>
      {canAssign && (
        <Button variant="link" size="xs" className="h-auto px-1 text-xs" onClick={() => setOpen(true)}>
          Change…
        </Button>
      )}
      {open && <EnvironmentPolicyDialog envId={envId} envName={envName} currentId={policy.id} onClose={() => setOpen(false)} />}
    </span>
  );
}
