"use client";

import { type ComposeCheckResult, envFileNames, type StackDetail, type StackIssue } from "@rampart/shared";
import { ComposeCheckDialog } from "@/components/posture/compose-findings";
import { postureApi } from "@/lib/posture";
import { Button } from "@rampart/ui/components/button";
import { Spinner } from "@rampart/ui/components/spinner";
import { Textarea } from "@rampart/ui/components/textarea";
import { toast } from "@rampart/ui/components/toast";
import { WarningText } from "@rampart/ui/components/notice-text";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ApiRequestError } from "@/lib/api/errors";
import { useCan, useHostBlocked } from "@/lib/permissions";
import { stackApi, stackKeys } from "@/lib/stacks";
import { reportError } from "@/lib/report-error";
import { useUnsavedGuard } from "@/components/unsaved-guard";
import { ComposeEditor } from "./compose-editor";
import { IssueList, issuesFromApi, type ShownIssue, shownIssues } from "./status";

/** keep: leave the stored .env alone; replace: send new text; remove: delete it. */
type EnvMode = "keep" | "replace" | "remove";

function apiIssues(error: unknown): StackIssue[] | null {
  if (!(error instanceof ApiRequestError)) return null;
  const issues = error.issues?.filter((i) => i.path === "composeYaml" || i.path === "env");
  return issues?.length ? issuesFromApi(issues) : null;
}

/** The .env is write-only: names are listed, values never come back from the API. */
export function EnvFilePanel({
  names,
  mode,
  onMode,
  text,
  onText,
  canEdit,
}: {
  names: string[];
  mode: EnvMode;
  onMode: (mode: EnvMode) => void;
  text: string;
  onText: (text: string) => void;
  canEdit: boolean;
}) {
  const typed = envFileNames(text);
  return (
    <section className="flex flex-col border-t border-border">
      <div className="flex h-8 items-center gap-2 bg-group-header px-4 text-xs font-medium text-muted-foreground">
        <span className="font-mono">.env</span>
        <span className="font-normal">· write-only: values are never shown again after saving</span>
        {canEdit && (
          <span className="ml-auto flex gap-1">
            {mode === "keep" ? (
              <>
                <Button variant="ghost" size="xs" onClick={() => onMode("replace")}>
                  {names.length ? "Replace" : "Add"}
                </Button>
                {names.length > 0 && (
                  <Button variant="ghost" size="xs" onClick={() => onMode("remove")}>
                    Remove
                  </Button>
                )}
              </>
            ) : (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  onMode("keep");
                  onText("");
                }}
              >
                Keep current
              </Button>
            )}
          </span>
        )}
      </div>
      {mode === "keep" && (
        <p className="px-4 py-2 text-xs text-muted-foreground">
          {names.length ? (
            <>
              Defines <span className="font-mono text-foreground">{names.join(", ")}</span>. Compose reads it for{" "}
              <span className="font-mono">{"${VAR}"}</span> and <span className="font-mono">env_file: .env</span>.
            </>
          ) : (
            "No .env. Use one for values the compose file shouldn't contain in plain text."
          )}
        </p>
      )}
      {mode === "remove" && <WarningText className="px-4 py-2 text-xs">The .env will be deleted when you save.</WarningText>}
      {mode === "replace" && (
        <div className="flex flex-col gap-1 px-4 py-2">
          <Textarea
            aria-label=".env contents"
            value={text}
            onChange={(e) => onText(e.target.value)}
            placeholder={"POSTGRES_PASSWORD=…\nAPI_TOKEN=…"}
            spellCheck={false}
            autoComplete="off"
            className="min-h-24 font-mono text-xs md:text-xs"
          />
          <p className="text-xs text-muted-foreground">
            {typed.length ? (
              <>
                Will define <span className="font-mono text-foreground">{typed.join(", ")}</span>, replacing the current file.
              </>
            ) : (
              "KEY=value, one per line. Replaces the whole current file."
            )}
          </p>
        </div>
      )}
    </section>
  );
}

/**
 * The compose file. Admins edit (Validate, Save, Save & deploy); operators read.
 * Viewers never get here: the API doesn't send them the file.
 */
export function EditorTab({
  envId,
  stack,
  busy,
  onDeploy,
}: {
  envId: string;
  stack: StackDetail;
  busy: boolean;
  onDeploy: () => void;
}) {
  const canManage = useCan("stacks:manage", envId);
  // Saving is fine on a read-only agent; deploying changes the host.
  const blocked = useHostBlocked(envId);
  const queryClient = useQueryClient();
  const saved = stack.composeYaml ?? "";
  const [draft, setDraft] = useState(saved);
  const [base, setBase] = useState(saved);
  const [envMode, setEnvMode] = useState<EnvMode>("keep");
  const [envText, setEnvText] = useState("");
  const [issues, setIssues] = useState<ShownIssue[]>([]);
  const [checked, setChecked] = useState<"ok" | null>(null);
  const [pending, setPending] = useState<"validate" | "save" | null>(null);
  const [check, setCheck] = useState<{ result: ComposeCheckResult | null; error: string | null } | null>(null);
  const dirty = draft !== base || envMode !== "keep";
  const unsaved = useUnsavedGuard(
    canManage && dirty,
    <>
      Your changes to <span className="font-mono">{stack.name}</span> aren&apos;t saved. Leaving loses them; the saved file stays as it is.
    </>,
  );

  // Someone else saved while we had no local edits: follow the server.
  if (saved !== base && draft === base) {
    setBase(saved);
    setDraft(saved);
  }

  function envBody(): { env?: string | null } {
    if (envMode === "replace") return { env: envText };
    if (envMode === "remove") return { env: null };
    return {};
  }

  async function validate() {
    setPending("validate");
    setChecked(null);
    try {
      const env = envMode === "replace" ? envText : envMode === "remove" ? "" : undefined;
      const result = await stackApi.validate(envId, { composeYaml: draft, stackId: stack.id, ...(env !== undefined ? { env } : {}) });
      setIssues(shownIssues(result));
      if (result.ok) setChecked("ok");
    } catch (error) {
      reportError("Couldn't validate", error);
    } finally {
      setPending(null);
    }
  }

  /** The posture rules on the draft (with the .env as edited), without saving. */
  async function runCheck() {
    setCheck({ result: null, error: null });
    try {
      const env = envMode === "replace" ? envText : envMode === "remove" ? "" : undefined;
      setCheck({ result: await postureApi.checkDraft(envId, { composeYaml: draft, stackId: stack.id, ...(env !== undefined ? { env } : {}) }), error: null });
    } catch (error) {
      setCheck({ result: null, error: error instanceof ApiRequestError ? error.message : "The check failed" });
    }
  }

  async function save(): Promise<boolean> {
    setPending("save");
    setChecked(null);
    try {
      const updated = await stackApi.update(envId, stack.id, { composeYaml: draft, ...envBody() });
      setIssues([]);
      setBase(updated.composeYaml ?? draft);
      setDraft(updated.composeYaml ?? draft);
      setEnvMode("keep");
      setEnvText("");
      queryClient.setQueryData(stackKeys.detail(envId, stack.id), updated);
      void queryClient.invalidateQueries({ queryKey: stackKeys.list(envId) });
      toast.add({ type: "success", title: "Saved", description: "Deploy to apply the changes." });
      return true;
    } catch (error) {
      const found = apiIssues(error);
      if (found) setIssues(found);
      else reportError("Couldn't save", error);
      return false;
    } finally {
      setPending(null);
    }
  }

  // ⌘S / Ctrl+S saves.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (!canManage) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "s" && (event.metaKey || event.ctrlKey) && !event.altKey) {
        event.preventDefault();
        if (pending === null) void saveRef.current();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canManage, pending]);

  return (
    <div className="flex flex-col">
      {canManage ? (
        <div className="flex min-h-10 touch:min-h-11 flex-wrap items-center gap-2 border-b border-row-divider px-4 py-1 text-xs text-muted-foreground max-md:py-2">
          {dirty ? <WarningText as="span">Unsaved changes</WarningText> : stack.changedSinceDeploy ? <span>Saved, not deployed yet</span> : <span>Matches what was last deployed</span>}
          {checked === "ok" && <span>· valid</span>}
          <span className="ml-auto flex flex-wrap items-center gap-2 max-md:ml-0 max-md:w-full max-md:[&>*]:flex-1">
            <Button variant="ghost" size="sm" onClick={() => void validate()} disabled={pending !== null}>
              {pending === "validate" && <Spinner data-icon="inline-start" />}
              Validate
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void runCheck()} disabled={pending !== null}>
              Check compose
            </Button>
            <Button variant="secondary" size="sm" onClick={() => void save()} disabled={!dirty || pending !== null}>
              {pending === "save" && <Spinner data-icon="inline-start" />}
              Save
              <kbd className="ml-1 font-mono text-[10px] max-md:hidden text-muted-foreground">⌘S</kbd>
            </Button>
            <Button
              size="sm"
              disabled={pending !== null || busy || blocked !== null || (!dirty && !stack.changedSinceDeploy && stack.deployedAt !== null)}
              title={blocked ?? undefined}
              onClick={async () => {
                if (dirty && !(await save())) return;
                onDeploy();
              }}
            >
              {dirty ? "Save & deploy" : "Deploy"}
            </Button>
          </span>
        </div>
      ) : (
        <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground">Read-only. Only admins can change the compose file.</p>
      )}
      <IssueList issues={issues} />
      <div className="h-[calc(100vh-22rem)] min-h-80">
        <ComposeEditor value={draft} onChange={
            canManage
              ? (v) => {
                  setDraft(v);
                  setChecked(null);
                }
              : undefined
          } readOnly={!canManage} issues={issues} label="Compose file" />
      </div>
      <EnvFilePanel names={stack.envNames} mode={envMode} onMode={setEnvMode} text={envText} onText={setEnvText} canEdit={canManage} />
      {check && <ComposeCheckDialog result={check.result} error={check.error} onClose={() => setCheck(null)} />}
      {unsaved.element}
    </div>
  );
}
