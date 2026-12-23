"use client";

import { describeWeakenings, type PolicySpec, weakerThan } from "@rampart/policy";
import { POLICY_REASON_MIN, type PolicyView } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { Field, FieldDescription, FieldError, FieldLabel } from "@rampart/ui/components/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rampart/ui/components/select";
import { Spinner } from "@rampart/ui/components/spinner";
import { Textarea } from "@rampart/ui/components/textarea";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { ApiRequestError } from "@/lib/api/errors";
import { policiesQuery, policyLabel, weakenings } from "@/lib/policies";
import { Skeleton } from "@rampart/ui/components/skeleton";
import { ErrorText } from "@rampart/ui/components/notice-text";

export const FOLLOW = "__follow";

/**
 * Pick a policy. One weaker than `reference` (the policy it would replace, or
 * the environment's for a stack) needs a typed reason; the API checks again
 * and answers 409 with the list if the browser's view was stale.
 */
export function AssignPolicyDialog({
  title,
  description,
  initial,
  reference,
  referenceName,
  follow,
  onAssign,
  onClose,
  extra,
  allowSame = false,
}: {
  title: string;
  description: React.ReactNode;
  /** The current choice (FOLLOW: follows the environment). */
  initial: string;
  /** What a weaker choice is measured against. */
  reference: PolicySpec | null;
  referenceName: string;
  /** Offer "Follow the environment (name)". */
  follow?: { label: string };
  onAssign: (policyId: string | null, reason: string | undefined) => Promise<void>;
  onClose: () => void;
  /** Below the picker (dry run). Gets the selected id. */
  extra?: (policyId: string) => React.ReactNode;
  /** Saving the current choice again is allowed (to give a new reason). */
  allowSame?: boolean;
}) {
  const { data: policies } = useQuery(policiesQuery());
  const reasonId = useId();
  const [selected, setSelected] = useState(initial);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [serverWeaker, setServerWeaker] = useState<string[] | null>(null);
  const [pending, setPending] = useState(false);

  const items = [
    ...(follow ? [{ value: FOLLOW, label: follow.label }] : []),
    ...(policies ?? []).map((p: PolicyView) => ({ value: p.id, label: `${policyLabel(p)}${p.builtIn ? " (built-in)" : ""}` })),
  ];
  const chosen = policies?.find((p) => p.id === selected) ?? null;
  const localWeaker = chosen && reference && selected !== FOLLOW ? describeWeakenings(weakerThan(chosen.spec, reference)) : [];
  const weaker = serverWeaker ?? localWeaker;
  const needsReason = weaker.length > 0;

  async function submit() {
    if (needsReason && reason.trim().length < POLICY_REASON_MIN) {
      setError(`Give a reason of at least ${POLICY_REASON_MIN} characters: it's kept with the change`);
      return;
    }
    setPending(true);
    try {
      await onAssign(selected === FOLLOW ? null : selected, needsReason ? reason.trim() : undefined);
      onClose();
    } catch (e) {
      const list = weakenings(e);
      if (list) {
        setServerWeaker(list);
        setError("This policy is weaker than the one it replaces: give a reason.");
      } else {
        setError(e instanceof ApiRequestError ? e.message : "Couldn't change the policy");
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <Field>
          <FieldLabel htmlFor={`${reasonId}-policy`}>Policy</FieldLabel>
          {policies ? (
            <Select
              items={items}
              value={selected}
              onValueChange={(v) => {
                setSelected(String(v));
                setServerWeaker(null);
                setError(null);
              }}
            >
              <SelectTrigger id={`${reasonId}-policy`} size="sm" className="w-80">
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
          ) : (
            <div role="status">
              <span className="sr-only">Loading the policies</span>
              <Skeleton className="h-8 w-full rounded-md touch:h-11" />
            </div>
          )}
        </Field>

        {needsReason && (
          <div className="flex flex-col gap-1 text-xs">
            <p className="text-foreground">
              Weaker than <span className="font-mono">{referenceName}</span>:
            </p>
            <ul className="max-h-32 overflow-y-auto rounded-md border border-border px-3 py-2 font-mono text-muted-foreground">
              {weaker.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          </div>
        )}
        {needsReason ? (
          <Field data-invalid={Boolean(error)}>
            <FieldLabel htmlFor={reasonId}>Reason</FieldLabel>
            <Textarea
              id={reasonId}
              rows={3}
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                setError(null);
              }}
              placeholder="Why the weaker policy is needed, and until when"
            />
            {error ? <FieldError>{error}</FieldError> : <FieldDescription>Kept in the audit log with your name, and shown where this policy applies until it's no longer weaker.</FieldDescription>}
          </Field>
        ) : (
          error && <ErrorText className="text-sm">{error}</ErrorText>
        )}

        {selected !== FOLLOW && extra?.(selected)}

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={pending || (selected === initial && !allowSame)} onClick={() => void submit()}>
            {pending && <Spinner data-icon="inline-start" />}
            {needsReason ? "Use weaker policy" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
