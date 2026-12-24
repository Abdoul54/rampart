"use client";

import { RULES_BY_ID, SECRET_RULE_ID } from "@rampart/policy";
import { type Finding, type FindingDetail, groupImage, imageUsers } from "@rampart/shared";
import { CopyButton } from "@rampart/ui/components/copy-button";
import { Button } from "@rampart/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@rampart/ui/components/sheet";
import { Spinner } from "@rampart/ui/components/spinner";
import { toast } from "@rampart/ui/components/toast";
import { FOCUS_ROW } from "@rampart/ui/lib/focus";
import { cn } from "@rampart/ui/lib/utils";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { NameList } from "@/components/bulk/dialogs";
import { useBulk } from "@/components/bulk/provider";
import { RelativeTime } from "@/components/relative-time";
import { ApiRequestError } from "@/lib/api/errors";
import { acceptFindings } from "@/lib/bulk";
import { useCan } from "@/lib/permissions";
import { findingQuery, postureApi, postureKeys, STATUS_LABEL } from "@/lib/posture";
import { reportError } from "@/lib/report-error";
import { ONLY_THESE_SECRETS, useAcceptFields } from "./accept-fields";
import { SeverityLabel, StatusLabel } from "./parts";
import { InlineSkeleton, SheetSkeleton } from "@/components/skeletons";

function Section({ title, mono = false, children }: { title: string; /** The title is a name. */ mono?: boolean; children: React.ReactNode }) {
  return (
    <section className="min-w-0 border-b border-border px-4 py-3">
      <h3 className={cn("mb-2 text-xs text-muted-foreground", mono && "font-mono wrap-anywhere text-foreground")}>{title}</h3>
      {children}
    </section>
  );
}

/** One finding, or every open one of a problem in an image: one reason, an audit entry each. */
function AcceptDialog({ envId, findings, onClose }: { envId: string; findings: [Finding, ...Finding[]]; onClose: () => void }) {
  const queryClient = useQueryClient();
  const bulk = useBulk();
  const [finding] = findings;
  const many = findings.length > 1;
  const extending = finding.status === "accepted";
  const accept = useAcceptFields(extending ? (finding.reason ?? "") : (finding.exception ?? ""));
  const [pending, setPending] = useState(false);

  async function submit() {
    const body = accept.read();
    if (!body) return;
    setPending(true);
    try {
      if (many) {
        const result = await acceptFindings(envId, { ids: findings.map((f) => f.id), ...body });
        if (result.counts.done < findings.length) bulk.report("findings.accept", result);
        else toast.add({ type: "success", title: "Risk accepted", description: `${finding.ruleId} in ${groupImage(finding)}, for ${imageUsers(findings)}` });
      } else {
        await postureApi.accept(envId, finding.id, body);
        toast.add({ type: "success", title: extending ? "Acceptance extended" : "Risk accepted", description: `${finding.ruleId} on ${finding.subject}` });
      }
      void queryClient.invalidateQueries({ queryKey: postureKeys.all(envId) });
      onClose();
    } catch (e) {
      accept.fail(e instanceof ApiRequestError ? e.message : "Couldn't accept the risk");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{extending ? "Extend acceptance" : many ? `Accept risk for ${imageUsers(findings)}` : "Accept risk"}</DialogTitle>
          <DialogDescription>
            <span className="font-mono">{finding.ruleId}</span> {many ? "in" : "on"} <span className="font-mono wrap-anywhere">{many ? groupImage(finding) : finding.subject}</span> stops
            counting against the score until the acceptance expires. Then it reopens if it&apos;s still violated. The reason is kept in the audit log
            {many ? ", for each service. One that starts using this image later shows as open." : "."}
            {finding.ruleId === SECRET_RULE_ID && ` ${ONLY_THESE_SECRETS}`}
          </DialogDescription>
        </DialogHeader>
        {many && <NameList heading="Will be accepted" count={imageUsers(findings)} rows={findings.map((f) => ({ key: f.id, name: f.subject }))} />}
        {accept.fields}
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

/**
 * Who uses the image: each service has a status of its own. Picking one shows
 * its containers, acceptance and history below.
 */
function ImageUsers({ finding, onSelect }: { finding: FindingDetail; onSelect: (id: string) => void }) {
  return (
    <section aria-label="Used by" className="border-b border-border pb-2">
      <h3 className="px-4 pt-3 pb-1 text-xs text-muted-foreground">Used by {imageUsers(finding.group)}: each has its own status</h3>
      <ul>
        {finding.group.map((f) => {
          const current = f.id === finding.id;
          return (
            <li key={f.id}>
              <button
                type="button"
                aria-current={current}
                onClick={() => onSelect(f.id)}
                className={cn(
                  "flex min-h-8 touch:min-h-11 w-full items-center justify-between gap-3 px-4 text-left text-xs",
                  FOCUS_ROW,
                  current ? "bg-primary-subtle" : "hover:bg-group-header",
                )}
              >
                <span className="truncate font-mono text-foreground">{f.subject}</span>
                <StatusLabel status={f.status} until={f.acceptedUntil} className="shrink-0" />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function FindingBody({ envId, finding, onSelect, partial }: { envId: string; finding: FindingDetail; onSelect: (id: string) => void; /** Its history is still loading. */ partial: boolean }) {
  const queryClient = useQueryClient();
  const canAccept = useCan("posture:accept", envId);
  const [accepting, setAccepting] = useState<[Finding, ...Finding[]] | null>(null);
  const [revoking, setRevoking] = useState(false);
  const rule = RULES_BY_ID.get(finding.ruleId);
  const live = finding.status === "open" || finding.status === "accepted";
  // One problem in an image that several services use.
  const shared = finding.group.length > 1;
  const [firstOpen, ...otherOpen] = finding.group.filter((f) => f.status === "open");
  const own = shared ? ` of ${finding.subject}` : "";

  async function revoke() {
    setRevoking(true);
    try {
      await postureApi.revoke(envId, finding.id);
      toast.add({ type: "success", title: "Acceptance revoked", description: shared ? `${finding.ruleId} on ${finding.subject} is open again.` : "The finding is open again." });
      void queryClient.invalidateQueries({ queryKey: postureKeys.all(envId) });
    } catch (e) {
      reportError("Couldn't revoke", e);
    } finally {
      setRevoking(false);
    }
  }

  const ownActions = canAccept && live && (
    <div className="flex flex-wrap gap-2 pt-1">
      <Button size="sm" variant={finding.status === "accepted" || shared ? "secondary" : "default"} onClick={() => setAccepting([finding])}>
        {finding.status === "accepted" ? "Extend acceptance…" : shared ? "Accept risk for this one…" : "Accept risk…"}
      </Button>
      {finding.status === "accepted" && (
        <Button size="sm" variant="ghost" onClick={() => void revoke()} disabled={revoking}>
          {revoking && <Spinner data-icon="inline-start" />}
          Revoke acceptance
        </Button>
      )}
    </div>
  );

  return (
    <>
      <SheetHeader className="gap-2 border-b border-border px-4 py-3">
        <SheetTitle className="flex items-center gap-2 text-sm">
          <span className="font-mono text-muted-foreground">{finding.ruleId}</span>
          {finding.title}
        </SheetTitle>
        <SheetDescription render={<div />} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <SeverityLabel severity={finding.severity} />
          {shared ? (
            <>
              <span className="font-mono wrap-anywhere text-foreground">{groupImage(finding)}</span>
              <span>{imageUsers(finding.group)}</span>
            </>
          ) : (
            <>
              <StatusLabel status={finding.status} until={finding.acceptedUntil} />
              <span className="font-mono text-foreground">{finding.subject}</span>
              <span>
                {STATUS_LABEL[finding.status].toLowerCase()} <RelativeTime iso={finding.statusChangedAt} />
              </span>
            </>
          )}
        </SheetDescription>
        {!shared && ownActions}
        {shared && canAccept && firstOpen && otherOpen.length > 0 && (
          <div className="flex pt-1">
            <Button size="sm" onClick={() => setAccepting([firstOpen, ...otherOpen])}>
              Accept risk for {imageUsers([firstOpen, ...otherOpen])}…
            </Button>
          </div>
        )}
      </SheetHeader>

      {shared && (
        <>
          <ImageUsers finding={finding} onSelect={onSelect} />
          <Section title={finding.subject} mono>
            <p className="text-xs text-muted-foreground">
              <StatusLabel status={finding.status} until={finding.acceptedUntil} /> · since <RelativeTime iso={finding.statusChangedAt} />
            </p>
            {ownActions}
          </Section>
        </>
      )}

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

      <Section title={`Affected containers${own} (${finding.containers.length})`}>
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
            <CopyButton text={rule.remediation.compose} aria-label="Copy snippet" className="absolute top-1.5 right-1.5" />
          </div>
        </Section>
      )}

      {finding.status === "accepted" && (
        <Section title={`Acceptance${own}`}>
          <dl className="grid grid-cols-[6rem_1fr] gap-y-1 text-xs">
            <dt className="text-muted-foreground">By</dt>
            <dd className="text-foreground">{finding.acceptedBy?.name ?? "—"}</dd>
            <dt className="text-muted-foreground">Until</dt>
            <dd className="text-foreground">{finding.acceptedUntil ? new Date(finding.acceptedUntil).toLocaleString() : "—"}</dd>
            <dt className="text-muted-foreground">Reason</dt>
            <dd className="whitespace-pre-wrap text-foreground">{finding.reason}</dd>
            {finding.acceptedSecrets && finding.acceptedSecrets.length > 0 && (
              <>
                <dt className="text-muted-foreground">Covers</dt>
                <dd className="flex flex-col gap-1">
                  {finding.acceptedSecrets.map((s) => (
                    <span key={`${s.ruleId} ${s.path}`} className="wrap-anywhere">
                      <span className="font-mono text-foreground">{s.path}</span> <span className="text-muted-foreground">{s.ruleId}</span>
                    </span>
                  ))}
                  <span className="text-muted-foreground">Another secret in a later image opens the finding again.</span>
                </dd>
              </>
            )}
          </dl>
        </Section>
      )}

      <Section title={`History${own}`}>
        {partial && <InlineSkeleton label="Loading its history" />}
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

      {accepting && <AcceptDialog envId={envId} findings={accepting} onClose={() => setAccepting(null)} />}
    </>
  );
}

/** Another service of the same problem: all but its history is here already. */
function sameProblem(previous: FindingDetail | undefined, id: string | null): FindingDetail | undefined {
  const next = previous?.group.find((f) => f.id === id);
  return previous && next && { ...next, group: previous.group, history: [] };
}

/** A finding in a side panel: evidence, remediation, affected containers, history, Accept risk. */
export function FindingSheet({
  envId,
  findingId,
  onSelect,
  onClose,
}: {
  envId: string;
  findingId: string | null;
  /** Show another finding: the one of another service using the same image. */
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const { data, error, isPending, isPlaceholderData } = useQuery({
    ...findingQuery(envId, findingId ?? ""),
    enabled: findingId !== null,
    placeholderData: (previous) => sameProblem(previous, findingId),
  });
  return (
    <Sheet open={findingId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="w-full gap-0 overflow-x-hidden overflow-y-auto p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        {data ? (
          <FindingBody envId={envId} finding={data} onSelect={onSelect} partial={isPlaceholderData} />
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
