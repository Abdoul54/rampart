"use client";

import { type PolicySpec, STRICT } from "@rampart/policy";
import type { PolicyView } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@rampart/ui/components/dropdown-menu";
import { toast } from "@rampart/ui/components/toast";
import { cn } from "@rampart/ui/lib/utils";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CopyIcon, DownloadIcon, EllipsisIcon, PencilIcon, PlusIcon, Trash2Icon, UploadIcon } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { useCan } from "@/lib/permissions";
import { policiesQuery, policyApi, policyKeys, policyLabel } from "@/lib/policies";
import { SEVERITY_LABEL } from "@/lib/posture";
import { count } from "@/lib/words";
import { EnvironmentPolicyDialog } from "./environment-policy";
import { type EditorTarget, ImportPolicyDialog, PolicyEditor } from "./policy-editor";
import { SkeletonRows } from "@rampart/ui/components/skeleton";

const GRID = "grid-cols-[minmax(9rem,1fr)_5rem_minmax(14rem,2fr)_minmax(10rem,1.4fr)_2rem]";
/** Phone (below md): name, mode and the menu; the editor has the rest. */
const NARROW = "max-md:grid-cols-[minmax(0,1fr)_5rem_2.75rem] max-md:[&>:nth-child(3)]:hidden max-md:[&>:nth-child(4)]:hidden";

/** "blocks critical, high · 2 rule actions · warns about unscanned images". */
function summary(spec: PolicySpec): string {
  const sev = spec.block.severities.map((s) => SEVERITY_LABEL[s].toLowerCase());
  const rules = Object.keys(spec.rules).length;
  const blocks = spec.mode === "block" ? "blocks" : "would block";
  const unscanned = { allow: "allows", warn: "warns about", block: blocks }[spec.images.unscanned];
  return [
    sev.length ? `${blocks} ${sev.join(", ")}` : "no severity blocks on its own",
    ...(rules ? [count(rules, "rule action")] : []),
    `${unscanned} unscanned images`,
  ].join(" · ");
}

/** `base`, or `base-2`, `base-3`… whichever isn't taken. */
function freeName(base: string, taken: string[]): string {
  let name = base.slice(0, 64);
  for (let i = 2; taken.includes(name); i++) name = `${base.slice(0, 60)}-${i}`;
  return name;
}

/** A copy of `spec` with a free name. */
const duplicate = (spec: PolicySpec, taken: string[]): PolicySpec => ({ ...structuredClone(spec), name: freeName(`${spec.name}-copy`, taken) });

function Assigned({ policy }: { policy: PolicyView }) {
  const { environments, stacks } = policy.assignedTo;
  if (!environments.length && !stacks.length) return <span className="text-muted-foreground">Not assigned</span>;
  return (
    <span className="truncate text-muted-foreground">
      {environments.map((e, i) => (
        <span key={e.id}>
          {i > 0 && ", "}
          <span className="font-mono text-foreground">{e.name}</span>
        </span>
      ))}
      {stacks.length > 0 && `${environments.length ? " · " : ""}${stacks.length} stack${stacks.length === 1 ? "" : "s"}`}
    </span>
  );
}

/** Settings → Policies: built-ins and custom policies, where each applies, and each environment's choice. */
export function PoliciesSettings({ environments }: { environments: { id: string; name: string }[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const queryClient = useQueryClient();
  const canManage = useCan("policies:manage");
  const { data: policies, isPending } = useQuery(policiesQuery());
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [importing, setImporting] = useState(params.get("import") === "1");
  const [deleting, setDeleting] = useState<PolicyView | null>(null);
  const [assigning, setAssigning] = useState<{ id: string; name: string; policyId: string } | null>(null);
  const taken = (policies ?? []).map((p) => p.name);

  function closeImport() {
    setImporting(false);
    if (params.get("import")) router.replace(pathname, { scroll: false });
  }

  // Each environment's policy, from the assignments (environments the user can read).
  const envPolicy = new Map<string, PolicyView>();
  for (const p of policies ?? []) for (const e of p.assignedTo.environments) envPolicy.set(e.id, p);

  return (
    <>
      <PageHeader title="Policies">
        {canManage && (
          <>
            <Button variant="secondary" size="sm" onClick={() => setImporting(true)}>
              <UploadIcon data-icon="inline-start" />
              Import YAML
            </Button>
            <Button size="sm" onClick={() => setEditor({ kind: "new", from: { ...structuredClone(STRICT), name: freeName("my-policy", taken), description: null } })}>
              <PlusIcon data-icon="inline-start" />
              New policy
            </Button>
          </>
        )}
      </PageHeader>

      <div className="flex-1 overflow-y-auto">
        {isPending || !policies ? (
          <SkeletonRows label="Loading policies" rows={4} columns={4} />
        ) : (
          <>
            <div className="flex h-8 items-center bg-group-header px-4 text-xs font-medium text-muted-foreground">
              {policies.length} policies
            </div>
            <div role="grid" aria-label="Policies">
              <div role="row" className={cn("grid h-8 items-center gap-3 border-b border-border px-4 text-xs text-muted-foreground", GRID, NARROW)}>
                <div role="columnheader">Name</div>
                <div role="columnheader">Mode</div>
                <div role="columnheader">What it does</div>
                <div role="columnheader">Applies to</div>
                <div role="columnheader">
                  <span className="sr-only">Actions</span>
                </div>
              </div>
              {policies.map((p) => {
                const editable = canManage && !p.builtIn;
                return (
                  <div key={p.id} role="row" className={cn("grid h-10 touch:h-11 items-center gap-3 border-b border-row-divider px-4 text-sm", GRID, NARROW)}>
                    <div role="gridcell" className="flex min-w-0 items-center gap-2">
                      <button
                        type="button"
                        className="truncate font-mono text-[13px] text-foreground underline-offset-2 hover:underline"
                        onClick={() => setEditor({ kind: editable ? "edit" : "view", policy: p })}
                      >
                        {p.name}
                      </button>
                      {p.builtIn && <span className="shrink-0 text-xs text-muted-foreground">built-in</span>}
                    </div>
                    <div role="gridcell" className="text-xs text-foreground">
                      {p.mode}
                    </div>
                    <div role="gridcell" className="truncate text-xs text-muted-foreground" title={p.description ?? undefined}>
                      {summary(p.spec)}
                    </div>
                    <div role="gridcell" className="flex min-w-0 text-xs">
                      <Assigned policy={p} />
                    </div>
                    <div role="gridcell">
                      <DropdownMenu>
                        <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${p.name}`} />}>
                          <EllipsisIcon />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-48">
                          <DropdownMenuItem onClick={() => setEditor({ kind: editable ? "edit" : "view", policy: p })}>
                            <PencilIcon />
                            {editable ? "Edit" : "View"}
                          </DropdownMenuItem>
                          <DropdownMenuItem render={<a href={policyApi.exportHref(p.id)} download />}>
                            <DownloadIcon />
                            Export YAML
                          </DropdownMenuItem>
                          {canManage && (
                            <DropdownMenuItem onClick={() => setEditor({ kind: "new", from: duplicate(p.spec, taken) })}>
                              <CopyIcon />
                              Duplicate
                            </DropdownMenuItem>
                          )}
                          {editable && (
                            <>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem variant="destructive" onClick={() => setDeleting(p)}>
                                <Trash2Icon />
                                Delete…
                              </DropdownMenuItem>
                            </>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </div>
                );
              })}
            </div>

            {environments.length > 0 && (
              <>
                <div className="mt-6 flex h-8 items-center border-t border-border bg-group-header px-4 text-xs font-medium text-muted-foreground">
                  Environments
                </div>
                <ul>
                  {environments.map((env) => (
                    <EnvironmentRow key={env.id} env={env} policy={envPolicy.get(env.id) ?? null} onChange={(policyId) => setAssigning({ ...env, policyId })} />
                  ))}
                </ul>
                <p className="px-4 py-3 text-xs text-muted-foreground">
                  A stack can use its own policy (on its page). One weaker than its environment&apos;s needs a reason and is shown on the stack.
                </p>
              </>
            )}
          </>
        )}
      </div>

      {editor && <PolicyEditor key={editor.kind === "new" ? `new-${editor.from.name}` : editor.policy.id} target={editor} onClose={() => setEditor(null)} />}
      {importing && <ImportPolicyDialog onClose={closeImport} />}
      {assigning && <EnvironmentPolicyDialog envId={assigning.id} envName={assigning.name} currentId={assigning.policyId} onClose={() => setAssigning(null)} />}
      {deleting && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => !open && setDeleting(null)}
          title={`Delete ${deleting.name}?`}
          description="The policy is deleted. It must not be assigned to any environment or stack: move them to another policy first. Its history stays in the audit log."
          confirmName={deleting.name}
          actionLabel="Delete policy"
          onConfirm={async (typed) => {
            await policyApi.remove(deleting.id, typed);
            toast.add({ type: "success", title: `${deleting.name} deleted` });
            void queryClient.invalidateQueries({ queryKey: policyKeys.all });
          }}
        />
      )}
    </>
  );
}

function EnvironmentRow({ env, policy, onChange }: { env: { id: string; name: string }; policy: PolicyView | null; onChange: (policyId: string) => void }) {
  const canAssign = useCan("policies:assign", env.id);
  return (
    <li className="flex h-10 touch:h-11 items-center gap-4 border-b border-row-divider px-4 text-sm">
      <Link href={`/env/${env.id}/posture`} className="w-40 shrink-0 truncate font-mono text-xs text-foreground hover:underline">
        {env.name}
      </Link>
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{policy ? policyLabel(policy) : "—"}</span>
      {canAssign && policy && (
        <Button variant="secondary" size="sm" onClick={() => onChange(policy.id)}>
          Change…
        </Button>
      )}
    </li>
  );
}
