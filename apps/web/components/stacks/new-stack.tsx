"use client";

import { type ComposeCheckResult, STACK_NAME_HINT, STACK_NAME_PATTERN, type StackIssue } from "@bulkhead/shared";
import { Button } from "@bulkhead/ui/components/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@bulkhead/ui/components/field";
import { Input } from "@bulkhead/ui/components/input";
import { Spinner } from "@bulkhead/ui/components/spinner";
import { toast } from "@bulkhead/ui/components/toast";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ApiRequestError } from "@/lib/api/errors";
import { NEW_STACK_TEMPLATE, stackApi, stackKeys } from "@/lib/stacks";
import { ComposeCheckDialog } from "@/components/posture/compose-findings";
import { postureApi } from "@/lib/posture";
import { ComposeEditor } from "./compose-editor";
import { EnvFilePanel } from "./editor-tab";
import { IssueList, issuesFromApi } from "./status";

export function NewStackForm({ envId, composeAvailable }: { envId: string; composeAvailable: boolean }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [yaml, setYaml] = useState(NEW_STACK_TEMPLATE);
  const [envMode, setEnvMode] = useState<"keep" | "replace" | "remove">("keep");
  const [envText, setEnvText] = useState("");
  const [issues, setIssues] = useState<StackIssue[]>([]);
  const [valid, setValid] = useState(false);
  const [pending, setPending] = useState<"validate" | "create" | "deploy" | null>(null);
  const [check, setCheck] = useState<{ result: ComposeCheckResult | null; error: string | null } | null>(null);
  const env = envMode === "replace" && envText.trim() ? envText : undefined;

  function checkName(): boolean {
    const ok = STACK_NAME_PATTERN.test(name);
    setNameError(ok ? null : STACK_NAME_HINT);
    return ok;
  }

  async function validate() {
    setPending("validate");
    setValid(false);
    try {
      const result = await stackApi.validate(envId, { composeYaml: yaml, ...(env ? { env } : {}), ...(name ? { name } : {}) });
      setIssues(result.ok ? [] : result.issues);
      setValid(result.ok);
    } catch (error) {
      toast.add({ type: "error", title: "Couldn't validate", description: error instanceof ApiRequestError ? error.message : undefined });
    } finally {
      setPending(null);
    }
  }

  async function runCheck() {
    setCheck({ result: null, error: null });
    try {
      setCheck({ result: await postureApi.checkDraft(envId, { composeYaml: yaml, ...(env ? { env } : {}), ...(name ? { name } : {}) }), error: null });
    } catch (error) {
      setCheck({ result: null, error: error instanceof ApiRequestError ? error.message : "The check failed" });
    }
  }

  async function create(deploy: boolean) {
    if (!checkName()) return;
    setPending(deploy ? "deploy" : "create");
    try {
      const stack = await stackApi.create(envId, { name, composeYaml: yaml, ...(env ? { env } : {}) });
      void queryClient.invalidateQueries({ queryKey: stackKeys.list(envId) });
      // The stack page runs the deploy, with its pre-deploy check.
      router.push(`/env/${envId}/stacks/${stack.id}${deploy ? "?deploy=1" : ""}`);
    } catch (error) {
      if (error instanceof ApiRequestError && error.issues?.length) {
        const nameIssue = error.issues.find((i) => i.path === "name");
        setNameError(nameIssue?.message ?? null);
        setIssues(issuesFromApi(error.issues.filter((i) => i.path !== "name")));
      } else if (error instanceof ApiRequestError && error.status === 409) {
        setNameError(error.message);
      } else {
        toast.add({ type: "error", title: "Couldn't create the stack", description: error instanceof ApiRequestError ? error.message : undefined });
      }
      setPending(null);
    }
  }

  return (
    <>
      <header className="flex h-11 shrink-0 items-center justify-between gap-4 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2 text-sm">
          <Link href={`/env/${envId}/stacks`} className="text-muted-foreground hover:text-foreground">
            Stacks
          </Link>
          <span className="text-muted-foreground">/</span>
          <h1 className="text-sm text-foreground">New stack</h1>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => void validate()} disabled={pending !== null}>
            {pending === "validate" && <Spinner data-icon="inline-start" />}
            Validate
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void runCheck()} disabled={pending !== null}>
            Check compose
          </Button>
          <Button variant="secondary" size="sm" onClick={() => void create(false)} disabled={pending !== null}>
            {pending === "create" && <Spinner data-icon="inline-start" />}
            Create
          </Button>
          <Button size="sm" onClick={() => void create(true)} disabled={pending !== null || !composeAvailable}>
            {pending === "deploy" && <Spinner data-icon="inline-start" />}
            {"Create & deploy"}
          </Button>
        </div>
      </header>

      <div className="flex flex-1 flex-col overflow-y-auto">
        <div className="border-b border-border px-4 py-3">
          <Field data-invalid={Boolean(nameError)} className="max-w-sm">
            <FieldLabel htmlFor="stack-name">Name</FieldLabel>
            <Input
              id="stack-name"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (nameError) setNameError(null);
              }}
              onBlur={() => name && checkName()}
              placeholder="my-app"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              aria-invalid={Boolean(nameError)}
              className="font-mono"
            />
            {nameError ? <FieldError>{nameError}</FieldError> : <FieldDescription>Also the compose project name on the host.</FieldDescription>}
          </Field>
        </div>
        <div className="flex h-8 items-center gap-2 bg-group-header px-4 text-xs font-medium text-muted-foreground">
          <span className="font-mono">compose.yml</span>
          <span className="font-normal">
            · images only: <span className="font-mono">build:</span> and files outside the stack folder aren&apos;t allowed
          </span>
          {valid && <span className="ml-auto font-normal">valid</span>}
        </div>
        <IssueList issues={issues} />
        <div className="h-[calc(100vh-24rem)] min-h-72">
          <ComposeEditor
            value={yaml}
            onChange={(v) => {
              setYaml(v);
              setValid(false);
            }}
            issues={issues}
            label="Compose file"
          />
        </div>
        <EnvFilePanel names={[]} mode={envMode} onMode={setEnvMode} text={envText} onText={setEnvText} canEdit />
      </div>
      {check && <ComposeCheckDialog result={check.result} error={check.error} onClose={() => setCheck(null)} />}
    </>
  );
}
