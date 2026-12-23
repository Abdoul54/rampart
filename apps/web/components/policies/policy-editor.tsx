"use client";

import {
  effectiveAction,
  type PolicySpec,
  policyToYaml,
  RULE_ACTIONS,
  type RuleAction,
  RULES,
  UNSCANNED_ACTIONS,
  type UnscannedAction,
  validatePolicy,
} from "@rampart/policy";
import { FINDING_SEVERITIES, type FindingSeverity, type PolicyView } from "@rampart/shared";
import { CopyButton } from "@rampart/ui/components/copy-button";
import { Button } from "@rampart/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { Field, FieldDescription, FieldLabel } from "@rampart/ui/components/field";
import { Input } from "@rampart/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rampart/ui/components/select";
import { Spinner } from "@rampart/ui/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@rampart/ui/components/tabs";
import { Textarea } from "@rampart/ui/components/textarea";
import { toast } from "@rampart/ui/components/toast";
import { ToggleGroup, ToggleGroupItem } from "@rampart/ui/components/toggle-group";
import { ErrorText } from "@rampart/ui/components/notice-text";
import { cn } from "@rampart/ui/lib/utils";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DownloadIcon } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { SeverityLabel } from "@/components/posture/parts";
import { ApiRequestError } from "@/lib/api/errors";
import { environmentsQuery } from "@/lib/environments";
import { policyApi, policyKeys } from "@/lib/policies";
import { SEVERITY_LABEL } from "@/lib/posture";
import { useUnsavedGuard } from "@/components/unsaved-guard";
import { DryRunPanel } from "./dry-run";

const DEFAULT = "__default";
const ACTION_LABEL: Record<RuleAction, string> = { block: "Block", warn: "Warn", off: "Off" };
const RULE_ITEMS = [{ value: DEFAULT, label: "By severity" }, ...RULE_ACTIONS.map((a) => ({ value: a, label: ACTION_LABEL[a] }))];
const UNSCANNED_LABEL: Record<UnscannedAction, string> = { allow: "Allow", warn: "Warn", block: "Block" };
const UNSCANNED_ITEMS = UNSCANNED_ACTIONS.map((a) => ({ value: a, label: UNSCANNED_LABEL[a] }));
const RULE_GRID = "grid-cols-[4.5rem_minmax(0,1fr)_5rem_9rem_4rem]";

export type EditorTarget = { kind: "view"; policy: PolicyView } | { kind: "edit"; policy: PolicyView } | { kind: "new"; from: PolicySpec };

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/yaml" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `${name}.rampart-policy.yaml`;
  a.click();
  URL.revokeObjectURL(url);
}

/** What the policy does to each rule, at the highest severity it reports. */
function RuleTable({ spec, readOnly, onChange }: { spec: PolicySpec; readOnly: boolean; onChange: (rules: PolicySpec["rules"]) => void }) {
  return (
    <div role="grid" aria-label="Rules" className="max-h-80 overflow-y-auto rounded-md border border-border">
      <div role="row" className={cn("sticky top-0 grid h-8 items-center gap-3 border-b border-border bg-group-header px-3 text-xs text-muted-foreground", RULE_GRID)}>
        <div role="columnheader">Rule</div>
        <div role="columnheader">Title</div>
        <div role="columnheader">Severity</div>
        <div role="columnheader">Action</div>
        <div role="columnheader">Result</div>
      </div>
      {RULES.map((rule) => {
        const own = spec.rules[rule.id];
        const result = effectiveAction(spec, rule.id, rule.severity);
        return (
          <div key={rule.id} role="row" className={cn("grid min-h-10 items-center gap-3 border-b border-row-divider px-3 text-xs last:border-b-0", RULE_GRID)}>
            <div role="gridcell" className="font-mono text-muted-foreground">
              {rule.id}
            </div>
            <div role="gridcell" className="truncate text-foreground" title={rule.summary}>
              {rule.title}
            </div>
            <div role="gridcell">
              <SeverityLabel severity={rule.severity} />
            </div>
            <div role="gridcell">
              <Select
                items={RULE_ITEMS}
                value={own ?? DEFAULT}
                disabled={readOnly}
                onValueChange={(v) => {
                  const next = { ...spec.rules };
                  if (v === DEFAULT) delete next[rule.id];
                  else next[rule.id] = v as RuleAction;
                  onChange(next);
                }}
              >
                <SelectTrigger size="sm" className="w-32" aria-label={`Action for ${rule.id}`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {RULE_ITEMS.map((i) => (
                    <SelectItem key={i.value} value={i.value}>
                      {i.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div role="gridcell" className={result === "block" && spec.mode === "block" ? "text-foreground" : "text-muted-foreground"}>
              {result === "block" && spec.mode === "warn" ? "warn*" : result}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Dry run of the draft in one environment the user can read. */
function DraftDryRun({ spec }: { spec: PolicySpec }) {
  const { data: environments } = useQuery(environmentsQuery());
  const [envId, setEnvId] = useState<string | null>(null);
  const items = (environments ?? []).map((e) => ({ value: e.id, label: e.name }));
  const chosen = envId ?? items[0]?.value ?? null;
  if (!items.length || !chosen) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        Dry run in
        <Select items={items} value={chosen} onValueChange={(v) => setEnvId(String(v))}>
          <SelectTrigger size="sm" className="w-48" aria-label="Environment">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {items.map((i) => (
              <SelectItem key={i.value} value={i.value}>
                {i.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <DryRunPanel key={chosen} envId={chosen} envName={items.find((i) => i.value === chosen)?.label} policy={{ spec }} />
    </div>
  );
}

/**
 * A policy: mode, the severities that block, per-rule overrides and
 * unscanned images, and its YAML (the format `rampart` CI reads). Built-ins
 * and other users' views are read-only.
 */
export function PolicyEditor({ target, onClose }: { target: EditorTarget; onClose: () => void }) {
  const queryClient = useQueryClient();
  const id = useId();
  const readOnly = target.kind === "view";
  const initial: PolicySpec = target.kind === "new" ? target.from : target.policy.spec;
  const [spec, setSpec] = useState<PolicySpec>(() => structuredClone(initial));
  const [errors, setErrors] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const unsaved = useUnsavedGuard(
    !readOnly && JSON.stringify(spec) !== JSON.stringify(initial),
    target.kind === "new" ? "This policy isn't created yet. Closing it loses what you filled in." : "Your changes to this policy aren't saved. Closing it loses them.",
  );
  const close = () => unsaved.leave(onClose);
  const set = (patch: Partial<PolicySpec>) => {
    setSpec((s) => ({ ...s, ...patch }));
    setErrors([]);
  };

  const validation = useMemo(() => validatePolicy({ apiVersion: "rampart/v1", kind: "Policy", ...spec, description: spec.description?.trim() ? spec.description : null }), [spec]);
  const yaml = validation.ok ? policyToYaml(validation.policy) : null;
  const overrides = Object.keys(spec.rules).length;

  async function save() {
    if (!validation.ok) {
      setErrors(validation.errors);
      return;
    }
    setPending(true);
    try {
      if (target.kind === "edit") {
        const { policy, weakened } = await policyApi.update(target.policy.id, validation.policy);
        toast.add({
          type: "success",
          title: `${policy.name} saved`,
          ...(weakened.length ? { description: `Weaker than before: ${weakened.slice(0, 3).join("; ")}${weakened.length > 3 ? "…" : ""}` } : {}),
        });
      } else {
        const policy = await policyApi.create(validation.policy);
        toast.add({ type: "success", title: `${policy.name} created` });
      }
      void queryClient.invalidateQueries({ queryKey: policyKeys.all });
      onClose();
    } catch (e) {
      setErrors(e instanceof ApiRequestError ? (e.issues?.length ? e.issues.map((i) => i.message) : [e.message]) : ["Couldn't save the policy"]);
    } finally {
      setPending(false);
    }
  }

  const title = target.kind === "new" ? "New policy" : target.kind === "edit" ? `Edit ${target.policy.name}` : target.policy.name;
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className={target.kind !== "new" ? "font-mono" : undefined}>{title}</DialogTitle>
          <DialogDescription>
            {target.kind === "view" && target.policy.builtIn
              ? "Built-in: read-only, it changes only with a Rampart release. Duplicate it to make your own."
              : "Block mode stops deploys on the actions that say Block; warn mode only reports them. Accepted findings never block."}
          </DialogDescription>
        </DialogHeader>

        <Tabs defaultValue="rules" className="gap-3">
          <TabsList variant="line" className="h-9 justify-start gap-2">
            <TabsTrigger value="rules" className="flex-none">
              Rules
            </TabsTrigger>
            <TabsTrigger value="yaml" className="flex-none">
              YAML
            </TabsTrigger>
            {!readOnly && (
              <TabsTrigger value="dry-run" className="flex-none">
                Dry run
              </TabsTrigger>
            )}
          </TabsList>

          <TabsContent value="rules" className="flex flex-col gap-4">
            <div className="grid grid-cols-2 gap-4">
              <Field>
                <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
                <Input id={`${id}-name`} className="font-mono" value={spec.name} disabled={readOnly} onChange={(e) => set({ name: e.target.value })} />
                <FieldDescription>Lowercase, digits and dashes: used in YAML and by the CLI.</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor={`${id}-mode`}>Mode</FieldLabel>
                <ToggleGroup
                  id={`${id}-mode`}
                  value={[spec.mode]}
                  onValueChange={(v: string[]) => v[0] && set({ mode: v[0] as PolicySpec["mode"] })}
                  variant="outline"
                  size="sm"
                  disabled={readOnly}
                  aria-label="Mode"
                >
                  <ToggleGroupItem value="warn">Warn</ToggleGroupItem>
                  <ToggleGroupItem value="block">Block</ToggleGroupItem>
                </ToggleGroup>
                <FieldDescription>{spec.mode === "block" ? "Stops deploys; flags running containers." : "Reports only. warn* = would block in block mode."}</FieldDescription>
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor={`${id}-description`}>Description</FieldLabel>
              <Textarea
                id={`${id}-description`}
                rows={2}
                value={spec.description ?? ""}
                disabled={readOnly}
                onChange={(e) => set({ description: e.target.value || null })}
              />
            </Field>
            <div className="grid grid-cols-2 gap-4">
              <Field>
                <FieldLabel htmlFor={`${id}-severities`}>Block findings of severity</FieldLabel>
                <ToggleGroup
                  id={`${id}-severities`}
                  multiple
                  value={spec.block.severities}
                  onValueChange={(v: string[]) => set({ block: { severities: FINDING_SEVERITIES.filter((s) => v.includes(s)) as FindingSeverity[] } })}
                  variant="outline"
                  size="sm"
                  disabled={readOnly}
                  aria-label="Blocking severities"
                >
                  {FINDING_SEVERITIES.map((s) => (
                    <ToggleGroupItem key={s} value={s}>
                      {SEVERITY_LABEL[s]}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
                <FieldDescription>Other severities warn. A rule&apos;s own action below wins.</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor={`${id}-unscanned`}>Images not scanned yet</FieldLabel>
                <Select items={UNSCANNED_ITEMS} value={spec.images.unscanned} disabled={readOnly} onValueChange={(v) => set({ images: { unscanned: v as UnscannedAction } })}>
                  <SelectTrigger id={`${id}-unscanned`} size="sm" className="w-32">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {UNSCANNED_ITEMS.map((i) => (
                      <SelectItem key={i.value} value={i.value}>
                        {i.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldDescription>The gate never pulls or scans: scan images before deploying.</FieldDescription>
              </Field>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">
                Rules · {overrides ? `${overrides} with their own action` : "all by severity"}
              </span>
              <RuleTable spec={spec} readOnly={readOnly} onChange={(rules) => set({ rules })} />
            </div>
          </TabsContent>

          <TabsContent value="yaml" className="flex flex-col gap-2">
            {yaml ? (
              <>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">rampart/v1: what Export downloads and Import and the CLI read.</span>
                  <CopyButton text={yaml} label="Copy" aria-label="Copy the YAML" size="xs" className="ml-auto" />
                  <Button size="xs" variant="ghost" onClick={() => download(spec.name, yaml)}>
                    <DownloadIcon data-icon="inline-start" />
                    Download
                  </Button>
                </div>
                <pre className="max-h-96 overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs leading-5 text-foreground">{yaml}</pre>
              </>
            ) : (
              <ul className="text-xs">
                {(validation.ok ? [] : validation.errors).map((e) => (
                  <ErrorText as="li" key={e}>{e}</ErrorText>
                ))}
              </ul>
            )}
          </TabsContent>

          {!readOnly && (
            <TabsContent value="dry-run">
              {validation.ok ? <DraftDryRun spec={validation.policy} /> : <p className="text-xs text-muted-foreground">Fix the policy first: {validation.errors[0]}</p>}
            </TabsContent>
          )}
        </Tabs>

        {errors.length > 0 && (
          <ul role="alert" className="text-xs">
            {errors.map((e) => (
              <ErrorText as="li" key={e}>{e}</ErrorText>
            ))}
          </ul>
        )}

        <DialogFooter>
          <Button variant="ghost" onClick={close}>
            {readOnly ? "Close" : "Cancel"}
          </Button>
          {!readOnly && (
            <Button disabled={pending} onClick={() => void save()}>
              {pending && <Spinner data-icon="inline-start" />}
              {target.kind === "new" ? "Create policy" : "Save"}
            </Button>
          )}
        </DialogFooter>
        {unsaved.element}
      </DialogContent>
    </Dialog>
  );
}

/** Import a rampart/v1 YAML file (validated by the API, which refuses unknown keys and rules). */
export function ImportPolicyDialog({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const id = useId();
  const [text, setText] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const unsaved = useUnsavedGuard(text.trim() !== "", "This policy isn't imported yet. Closing it loses the YAML.");
  const close = () => unsaved.leave(onClose);

  async function submit() {
    setPending(true);
    try {
      const policy = await policyApi.importYaml(text);
      toast.add({ type: "success", title: `${policy.name} imported` });
      void queryClient.invalidateQueries({ queryKey: policyKeys.all });
      onClose();
    } catch (e) {
      setErrors(e instanceof ApiRequestError ? (e.issues?.length ? e.issues.map((i) => i.message) : [e.message]) : ["Couldn't import the policy"]);
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import policy</DialogTitle>
          <DialogDescription>
            A <span className="font-mono">rampart/v1</span> policy file, as Export writes it. It becomes a new custom policy; it isn&apos;t assigned anywhere yet.
          </DialogDescription>
        </DialogHeader>
        <Field>
          <FieldLabel htmlFor={`${id}-file`}>File</FieldLabel>
          <Input
            id={`${id}-file`}
            type="file"
            accept=".yaml,.yml,application/yaml,text/yaml"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (file) {
                setText(await file.text());
                setErrors([]);
              }
            }}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-yaml`}>Or paste it</FieldLabel>
          <Textarea
            id={`${id}-yaml`}
            rows={12}
            className="font-mono text-xs"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setErrors([]);
            }}
            placeholder={"apiVersion: rampart/v1\nkind: Policy\nname: my-policy\nmode: block\n…"}
          />
        </Field>
        {errors.length > 0 && (
          <ul role="alert" className="text-xs">
            {errors.map((e) => (
              <ErrorText as="li" key={e}>{e}</ErrorText>
            ))}
          </ul>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button disabled={pending || !text.trim()} onClick={() => void submit()}>
            {pending && <Spinner data-icon="inline-start" />}
            Import
          </Button>
        </DialogFooter>
        {unsaved.element}
      </DialogContent>
    </Dialog>
  );
}
