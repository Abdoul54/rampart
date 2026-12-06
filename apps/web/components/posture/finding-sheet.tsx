"use client";

import { RULES_BY_ID } from "@rampart/policy";
import { ACCEPT_DEFAULT_DAYS, type FindingDetail } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { Field, FieldDescription, FieldError, FieldLabel } from "@rampart/ui/components/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rampart/ui/components/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@rampart/ui/components/sheet";
import { Spinner } from "@rampart/ui/components/spinner";
import { Textarea } from "@rampart/ui/components/textarea";
import { toast } from "@rampart/ui/components/toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, CopyIcon } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { ApiRequestError } from "@/lib/api/errors";
import { useCan } from "@/lib/permissions";
import { findingQuery, postureApi, postureKeys, STATUS_LABEL } from "@/lib/posture";
import { SeverityLabel, StatusLabel } from "./parts";
import { SheetSkeleton } from "@/components/skeletons";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="min-w-0 border-b border-border px-4 py-3">
      <h3 className="mb-2 text-xs text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="Copy snippet"
      className="absolute top-1.5 right-1.5"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
}

const DAY_OPTIONS = [
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "180", label: "180 days" },
  { value: "365", label: "365 days (maximum)" },
];

function AcceptDialog({ envId, finding, onClose }: { envId: string; finding: FindingDetail; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState(finding.status === "accepted" ? (finding.reason ?? "") : (finding.exception ?? ""));
  const [days, setDays] = useState(String(ACCEPT_DEFAULT_DAYS));
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const extending = finding.status === "accepted";

  async function submit() {
    if (reason.trim().length < 10) {
      setError("Explain why the risk is acceptable (at least 10 characters)");
      return;
    }
    setPending(true);
    try {
      await postureApi.accept(envId, finding.id, { reason: reason.trim(), days: Number(days) });
      toast.add({ type: "success", title: extending ? "Acceptance extended" : "Risk accepted", description: `${finding.ruleId} on ${finding.subject}` });
      void queryClient.invalidateQueries({ queryKey: postureKeys.all(envId) });
      onClose();
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : "Couldn't accept the risk");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{extending ? "Extend acceptance" : "Accept risk"}</DialogTitle>
          <DialogDescription>
            <span className="font-mono">{finding.ruleId}</span> on <span className="font-mono">{finding.subject}</span> stops counting against the score until the
            acceptance expires. Then it reopens if it's still violated. The reason is kept in the audit log.
          </DialogDescription>
        </DialogHeader>
        <Field data-invalid={Boolean(error)}>
          <FieldLabel htmlFor="accept-reason">Reason</FieldLabel>
          <Textarea
            id="accept-reason"
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              setError(null);
            }}
            rows={4}
            placeholder="Why is this acceptable here, and what limits the risk?"
            autoFocus
          />
          {error && <FieldError>{error}</FieldError>}
        </Field>
        <Field>
          <FieldLabel htmlFor="accept-days">Expires after</FieldLabel>
          <Select items={DAY_OPTIONS} value={days} onValueChange={(v) => setDays(String(v))}>
            <SelectTrigger id="accept-days" size="sm" className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DAY_OPTIONS.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FieldDescription>Until {new Date(Date.now() + Number(days) * 86_400_000).toLocaleDateString()}.</FieldDescription>
        </Field>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={pending}>
            {pending && <Spinner data-icon="inline-start" />}
            {extending ? "Extend" : "Accept risk"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function FindingBody({ envId, finding }: { envId: string; finding: FindingDetail }) {
  const queryClient = useQueryClient();
  const canAccept = useCan("posture:accept", envId);
  const [accepting, setAccepting] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const rule = RULES_BY_ID.get(finding.ruleId);
  const live = finding.status === "open" || finding.status === "accepted";

  async function revoke() {
    setRevoking(true);
    try {
      await postureApi.revoke(envId, finding.id);
      toast.add({ type: "success", title: "Acceptance revoked", description: "The finding is open again." });
      void queryClient.invalidateQueries({ queryKey: postureKeys.all(envId) });
    } catch (e) {
      toast.add({ type: "error", title: "Couldn't revoke", description: e instanceof ApiRequestError ? e.message : undefined });
    } finally {
      setRevoking(false);
    }
  }

  return (
    <>
      <SheetHeader className="gap-2 border-b border-border px-4 py-3">
        <SheetTitle className="flex items-center gap-2 text-sm">
          <span className="font-mono text-muted-foreground">{finding.ruleId}</span>
          {finding.title}
        </SheetTitle>
        <SheetDescription render={<div />} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <SeverityLabel severity={finding.severity} />
          <StatusLabel status={finding.status} until={finding.acceptedUntil} />
          <span className="font-mono text-foreground">{finding.subject}</span>
          <span>
            {STATUS_LABEL[finding.status].toLowerCase()} <RelativeTime iso={finding.statusChangedAt} />
          </span>
        </SheetDescription>
        {canAccept && live && (
          <div className="flex gap-2 pt-1">
            <Button size="sm" variant={finding.status === "accepted" ? "secondary" : "default"} onClick={() => setAccepting(true)}>
              {finding.status === "accepted" ? "Extend acceptance…" : "Accept risk…"}
            </Button>
            {finding.status === "accepted" && (
              <Button size="sm" variant="ghost" onClick={() => void revoke()} disabled={revoking}>
                {revoking && <Spinner data-icon="inline-start" />}
                Revoke acceptance
              </Button>
            )}
          </div>
        )}
      </SheetHeader>

      {finding.violatesPolicy && (
        <Section title="Policy">
          <p className="text-sm text-foreground">
            Policy <span className="font-mono">{finding.violatesPolicy}</span> blocks this on deploy. The running container is flagged, never stopped: fix it and
            redeploy, or accept the risk.
          </p>
        </Section>
      )}
      {finding.exception && (
        <Section title={finding.exempt ? "Documented exception · exempt from block policies (verified)" : "Documented exception"}>
          <p className="text-sm text-foreground">
            {finding.exception}
            {finding.exceptionLink && (
              <>
                {" "}
                <a href={finding.exceptionLink} target="_blank" rel="noopener noreferrer" className="underline decoration-primary underline-offset-4 hover:decoration-2">
                  How to install with compose
                </a>
              </>
            )}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">It still needs an admin to accept it; the reason above is prefilled.</p>
        </Section>
      )}

      {finding.awaitingScan && (
        <Section title="Awaiting scan">
          <p className="text-sm text-muted-foreground">
            The container now runs an image that isn&apos;t scanned yet. This finding keeps its status until the scan finishes, then it&apos;s judged again.
          </p>
        </Section>
      )}

      {rule && (
        <Section title="What it means">
          <p className="text-sm text-foreground">{rule.summary}</p>
        </Section>
      )}

      <Section title="Evidence">
        <p className="font-mono text-xs break-words text-foreground">{finding.detail}</p>
      </Section>

      <Section title={`Affected containers (${finding.containers.length})`}>
        {finding.containers.length ? (
          <ul className="flex flex-col gap-1">
            {finding.containers.map((c) => (
              <li key={c.id} className="flex items-center gap-2 text-xs">
                <Link href={`/env/${envId}/containers/${c.id}`} className="font-mono text-foreground underline-offset-2 hover:underline">
                  {c.name}
                </Link>
                <span className="text-muted-foreground">{c.state}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">{live ? "Not seen since the API started: the next evaluation fills this in." : "None: the finding isn't open."}</p>
        )}
        {finding.project && (
          <p className="mt-2 text-xs text-muted-foreground">
            Compose project <span className="font-mono text-foreground">{finding.project}</span>
          </p>
        )}
      </Section>

      {rule && (
        <Section title="Why it matters">
          <p className="text-sm text-foreground">{rule.description}</p>
          {rule.technical && <p className="mt-2 text-xs text-muted-foreground">{rule.technical}</p>}
        </Section>
      )}

      {rule && (
        <Section title="How to fix it">
          <p className="mb-2 text-sm text-foreground">{rule.remediation.text}</p>
          <div className="relative">
            <pre className="overflow-x-auto rounded-md border border-border bg-background p-3 pr-10 font-mono text-xs leading-5 text-foreground">
              {rule.remediation.compose}
            </pre>
            <CopyButton text={rule.remediation.compose} />
          </div>
        </Section>
      )}

      {finding.status === "accepted" && (
        <Section title="Acceptance">
          <dl className="grid grid-cols-[6rem_1fr] gap-y-1 text-xs">
            <dt className="text-muted-foreground">By</dt>
            <dd className="text-foreground">{finding.acceptedBy?.name ?? "—"}</dd>
            <dt className="text-muted-foreground">Until</dt>
            <dd className="text-foreground">{finding.acceptedUntil ? new Date(finding.acceptedUntil).toLocaleString() : "—"}</dd>
            <dt className="text-muted-foreground">Reason</dt>
            <dd className="whitespace-pre-wrap text-foreground">{finding.reason}</dd>
          </dl>
        </Section>
      )}

      <Section title="History">
        <ol className="flex flex-col gap-2">
          {finding.history.map((e) => (
            <li key={`${e.at}-${e.to}`} className="text-xs">
              <div className="flex items-center gap-2">
                <span className="text-foreground">
                  {e.from ? `${STATUS_LABEL[e.from]} → ${STATUS_LABEL[e.to]}` : STATUS_LABEL[e.to]}
                </span>
                <span className="text-muted-foreground">{e.actor ? e.actor.name : "Rampart"}</span>
                <span className="ml-auto text-muted-foreground" title={new Date(e.at).toLocaleString()}>
                  {new Date(e.at).toLocaleDateString()}
                </span>
              </div>
              {e.reason && <p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">{e.reason}</p>}
            </li>
          ))}
        </ol>
      </Section>

      {accepting && <AcceptDialog envId={envId} finding={finding} onClose={() => setAccepting(false)} />}
    </>
  );
}

/** A finding in a side panel: evidence, remediation, affected containers, history, Accept risk. */
export function FindingSheet({ envId, findingId, onClose }: { envId: string; findingId: string | null; onClose: () => void }) {
  const { data, error, isPending } = useQuery({ ...findingQuery(envId, findingId ?? ""), enabled: findingId !== null });
  return (
    <Sheet open={findingId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="w-full gap-0 overflow-x-hidden overflow-y-auto p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        {data ? (
          <FindingBody envId={envId} finding={data} />
        ) : error || !isPending ? (
          <SheetHeader className="px-4 py-3">
            <SheetTitle className="text-sm">Finding not found</SheetTitle>
            <SheetDescription>It may belong to another environment.</SheetDescription>
          </SheetHeader>
        ) : (
          <>
            {/* A dialog needs a name while its content loads. */}
            <SheetTitle className="sr-only">Loading the finding</SheetTitle>
            <SheetSkeleton label="Loading the finding" />
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
