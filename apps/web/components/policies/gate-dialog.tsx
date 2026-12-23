"use client";

import { type GateItem, type GateStatus, RULES_BY_ID } from "@rampart/policy";
import { ACCEPT_DEFAULT_DAYS, type ComposeCheckResult, POLICY_REASON_MIN } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { Field, FieldDescription, FieldError, FieldLabel } from "@rampart/ui/components/field";
import { Spinner } from "@rampart/ui/components/spinner";
import { Textarea } from "@rampart/ui/components/textarea";
import { toast } from "@rampart/ui/components/toast";
import { ErrorText } from "@rampart/ui/components/notice-text";
import { cn } from "@rampart/ui/lib/utils";
import { FOCUS_ROW } from "@rampart/ui/lib/focus";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { SeverityLabel } from "@/components/posture/parts";
import { ApiRequestError } from "@/lib/api/errors";
import { useCan } from "@/lib/permissions";
import { policyApi } from "@/lib/policies";
import { postureKeys } from "@/lib/posture";
import { count } from "@/lib/words";
import { ListSkeleton } from "@/components/skeletons";

export interface DeployOverride {
  reason: string;
  blockingKeys: string[];
}

const SECTIONS: { status: GateStatus; title: string; hint: string }[] = [
  { status: "blocking", title: "Blocking", hint: "The policy stops the deploy until each is fixed or accepted." },
  { status: "warning", title: "Warnings", hint: "They don't stop the deploy." },
  { status: "accepted", title: "Accepted", hint: "A risk acceptance covers these: they don't block." },
  { status: "exempt", title: "Exempt", hint: "Verified documented exceptions." },
];

/** Accept one blocking finding from the gate: it becomes an accepted finding on `stack/service`. */
function AcceptForm({ envId, stackId, item, onDone, onCancel }: { envId: string; stackId: string; item: GateItem; onDone: () => void; onCancel: () => void }) {
  const queryClient = useQueryClient();
  const id = useId();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function submit() {
    if (reason.trim().length < 10) {
      setError("Explain why the risk is acceptable (at least 10 characters)");
      return;
    }
    if (!item.ruleId || !item.service) return;
    setPending(true);
    try {
      await policyApi.acceptGate(envId, stackId, { ruleId: item.ruleId, service: item.service, reason: reason.trim(), days: ACCEPT_DEFAULT_DAYS });
      toast.add({ type: "success", title: "Risk accepted", description: `${item.ruleId} on ${item.subject} for ${ACCEPT_DEFAULT_DAYS} days` });
      void queryClient.invalidateQueries({ queryKey: postureKeys.all(envId) });
      onDone();
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : "Couldn't accept the risk");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-background p-3">
      <Field data-invalid={Boolean(error)}>
        <FieldLabel htmlFor={id}>Why is this risk acceptable here?</FieldLabel>
        <Textarea
          id={id}
          rows={3}
          value={reason}
          autoFocus
          onChange={(e) => {
            setReason(e.target.value);
            setError(null);
          }}
          placeholder="What limits the risk, and until when?"
        />
        {error ? <FieldError>{error}</FieldError> : <FieldDescription>Accepted for {ACCEPT_DEFAULT_DAYS} days on <span className="font-mono">{item.subject}</span>, before and after deploy. Kept in the audit log; revoke it from Posture.</FieldDescription>}
      </Field>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" onClick={() => void submit()} disabled={pending}>
          {pending && <Spinner data-icon="inline-start" />}
          Accept risk
        </Button>
      </div>
    </div>
  );
}

function GateRow({
  item,
  open,
  onToggle,
  action,
}: {
  item: GateItem;
  open: boolean;
  onToggle: () => void;
  action?: React.ReactNode;
}) {
  const blocking = item.status === "blocking";
  const rule = item.ruleId ? RULES_BY_ID.get(item.ruleId) : undefined;
  return (
    <li className="border-b border-border last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className={cn("grid w-full grid-cols-[5rem_minmax(0,1fr)_auto] items-start gap-3 px-3 py-2 text-left text-xs hover:bg-group-header", FOCUS_ROW)}
      >
        {item.severity ? <SeverityLabel severity={item.severity} /> : <span className="text-muted-foreground">Unscanned</span>}
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            {item.ruleId && <span className="shrink-0 font-mono text-muted-foreground">{item.ruleId}</span>}
            <span className="truncate text-foreground">{item.title}</span>
            {item.status === "warning" && item.wouldBlock && <span className="shrink-0 text-muted-foreground">· blocks in block mode</span>}
          </span>
          <span className="break-words font-mono text-muted-foreground">{item.kind === "unscanned" ? item.image : item.detail}</span>
          {item.exemptReason && <span className="text-muted-foreground">Exempt: {item.exemptReason}</span>}
          {/* Blocking items always say how to fix them. */}
          {blocking && item.remediation && (
            <span className="text-foreground">
              <span className="text-muted-foreground">Fix: </span>
              {item.remediation.text}
            </span>
          )}
        </span>
        <span className="font-mono text-muted-foreground">{item.service ?? item.subject}</span>
      </button>
      {open && (item.remediation || action) && (
        <div className="flex flex-col gap-2 px-3 pb-3 text-xs">
          {rule && (
            <p className="text-foreground">
              {rule.summary} <span className="text-muted-foreground">{rule.description}</span>
            </p>
          )}
          {!blocking && item.remediation && <p className="text-foreground">{item.remediation.text}</p>}
          {item.remediation?.compose && (
            <pre className="overflow-x-auto rounded-md border border-border bg-background p-2 font-mono leading-5 text-foreground">{item.remediation.compose}</pre>
          )}
          {action}
        </div>
      )}
    </li>
  );
}

/** Every gate item, grouped by what it does to the deploy. */
export function GateList({
  result,
  accept,
}: {
  result: ComposeCheckResult;
  /** Render the accept control for a blocking finding (null: none). */
  accept?: (item: GateItem, close: () => void) => React.ReactNode;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const { gate } = result;
  return (
    <div className="flex max-h-[26rem] flex-col gap-3 overflow-y-auto">
      {SECTIONS.map(({ status, title, hint }) => {
        const items = gate.items.filter((i) => i.status === status);
        if (items.length === 0) return null;
        return (
          <section key={status} aria-label={title} className="flex flex-col gap-1">
            <h3 className="flex items-baseline gap-2 text-xs">
              <span className={cn("font-medium", status === "blocking" ? "text-foreground" : "text-muted-foreground")}>
                {title} <span className="tabular-nums">{items.length}</span>
              </span>
              <span className="text-muted-foreground">{hint}</span>
            </h3>
            <ul className="rounded-md border border-border">
              {items.map((item) => (
                <GateRow
                  key={item.key}
                  item={item}
                  open={expanded === item.key}
                  onToggle={() => setExpanded(expanded === item.key ? null : item.key)}
                  action={status === "blocking" && item.kind === "finding" && accept ? accept(item, () => setExpanded(null)) : undefined}
                />
              ))}
            </ul>
          </section>
        );
      })}
      {result.imagesUnknown.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Not on this host yet, so their user and healthcheck are judged after deploy:{" "}
          <span className="font-mono text-foreground">{result.imagesUnknown.join(", ")}</span>.
        </p>
      )}
    </div>
  );
}

/** One line on what the policy says about this deploy. */
export function gateSummary(result: ComposeCheckResult): string {
  const { gate, policy } = result;
  const c = gate.counts;
  if (gate.blocked) return `Blocked by policy ${policy.name}: ${count(c.blocking, "blocking item")}${c.warning ? `, ${count(c.warning, "warning")}` : ""}.`;
  if (c.warning) return `Policy ${policy.name} (${policy.mode}) allows this deploy with ${count(c.warning, "warning")}. Deploying records that you saw them.`;
  return `Policy ${policy.name} (${policy.mode}): nothing blocks or warns.`;
}

/**
 * Deploy and redeploy: the stack's policy applied to the file. Block mode
 * stops it on blocking items: fix them, accept the risk (posture:accept), or
 * an admin overrides with a typed reason (break-glass, audited, shown on the
 * stack until the next clean deploy).
 */
export function GateDialog({
  envId,
  stackId,
  title,
  actionLabel,
  result,
  error,
  notice,
  onCancel,
  onDeploy,
  onRecheck,
}: {
  envId: string;
  stackId: string;
  title: string;
  actionLabel: string;
  /** null while the check runs. */
  result: ComposeCheckResult | null;
  error: string | null;
  /** Why the dialog is back (the server's gate changed since it was shown). */
  notice?: string | null;
  onCancel: () => void;
  onDeploy: (acknowledged: number, override?: DeployOverride) => Promise<void> | void;
  /** Run the check again (after an acceptance). */
  onRecheck: () => Promise<void> | void;
}) {
  const canAccept = useCan("posture:accept", envId);
  const canOverride = useCan("policies:override", envId);
  const reasonId = useId();
  const [pending, setPending] = useState(false);
  const [accepting, setAccepting] = useState<string | null>(null);
  const [overriding, setOverriding] = useState(false);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);

  const gate = result?.gate;
  const blocked = gate?.blocked ?? false;
  const acknowledged = gate ? gate.counts.blocking + gate.counts.warning : 0;

  async function deploy(override?: DeployOverride) {
    setPending(true);
    try {
      await onDeploy(acknowledged, override);
    } finally {
      setPending(false);
    }
  }

  function submitOverride() {
    if (!gate) return;
    if (reason.trim().length < POLICY_REASON_MIN) {
      setReasonError(`Give a reason of at least ${POLICY_REASON_MIN} characters: it's kept with the override`);
      return;
    }
    void deploy({ reason: reason.trim(), blockingKeys: gate.items.filter((i) => i.status === "blocking").map((i) => i.key) });
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {result ? gateSummary(result) : error ? "The pre-deploy check failed." : "Checking the compose file against the policy…"}
          </DialogDescription>
        </DialogHeader>
        {notice && <p className="text-xs text-foreground">{notice}</p>}
        {result ? (
          <GateList
            result={result}
            accept={
              canAccept
                ? (item, close) =>
                    accepting === item.key ? (
                      <AcceptForm
                        envId={envId}
                        stackId={stackId}
                        item={item}
                        onCancel={() => setAccepting(null)}
                        onDone={() => {
                          setAccepting(null);
                          close();
                          void onRecheck();
                        }}
                      />
                    ) : (
                      <div>
                        <Button size="sm" variant="secondary" onClick={() => setAccepting(item.key)}>
                          Accept risk…
                        </Button>
                      </div>
                    )
                : undefined
            }
          />
        ) : error ? (
          <ErrorText className="text-sm">{error}</ErrorText>
        ) : (
          <ListSkeleton label="Checking the stack against its policy" rows={3} columns={2} grid="grid-cols-[5rem_minmax(0,1fr)]" className="rounded-md border border-border" />
        )}

        {blocked && overriding && (
          <Field data-invalid={Boolean(reasonError)}>
            <FieldLabel htmlFor={reasonId}>Override reason</FieldLabel>
            <Textarea
              id={reasonId}
              rows={3}
              value={reason}
              autoFocus
              onChange={(e) => {
                setReason(e.target.value);
                setReasonError(null);
              }}
              placeholder="Why this has to ship now, and when it will be fixed"
            />
            {reasonError ? (
              <FieldError>{reasonError}</FieldError>
            ) : (
              <FieldDescription>
                Recorded with your name and the {count(gate?.counts.blocking ?? 0, "blocking item")} in the audit log, and shown on the stack until a deploy passes the policy.
              </FieldDescription>
            )}
          </Field>
        )}

        <DialogFooter className="items-center">
          {blocked && !canOverride && <span className="mr-auto text-xs text-muted-foreground">Ask an admin to accept the risk or override.</span>}
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          {!blocked ? (
            <Button disabled={!result || pending} onClick={() => void deploy()}>
              {pending && <Spinner data-icon="inline-start" />}
              {acknowledged ? `${actionLabel} anyway (${count(acknowledged, "warning")})` : actionLabel}
            </Button>
          ) : !canOverride ? (
            <Button disabled>Blocked by {result?.policy.name}</Button>
          ) : !overriding ? (
            <Button variant="secondary" onClick={() => setOverriding(true)}>
              Override…
            </Button>
          ) : (
            <Button variant="destructive" disabled={pending} onClick={submitOverride}>
              {pending && <Spinner data-icon="inline-start" />}
              {actionLabel} with override
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
