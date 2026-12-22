"use client";

import { BULK_REMOVE_WORD, type BulkCounts, type BulkItemResult } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Checkbox } from "@rampart/ui/components/checkbox";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { Field, FieldLabel } from "@rampart/ui/components/field";
import { Spinner } from "@rampart/ui/components/spinner";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { type BulkKind, bulkDoing, bulkJobQuery, bulkOutcome, bulkProgress, bulkWords, countOf, isJobGone } from "@/lib/bulk";

export interface NamedRow {
  key: string;
  name: string;
  /** Why it's left alone, or what went wrong. */
  note?: string | null;
}

/** Every name, under a heading that says what happens to them. Long lists scroll in their box. */
export function NameList({ heading, count, rows }: { heading: string; count: string; rows: NamedRow[] }) {
  const id = useId();
  if (rows.length === 0) return null;
  return (
    <div className="rounded-md border border-border">
      <div className="flex h-8 items-center justify-between border-b border-border px-3 text-xs text-muted-foreground">
        <span id={id}>{heading}</span>
        <span className="tabular-nums">{count}</span>
      </div>
      <ul className="max-h-40 overflow-auto py-1" aria-labelledby={id}>
        {rows.map((r) => (
          <li key={r.key} className="flex flex-wrap items-baseline justify-between gap-x-3 px-3 py-0.5 text-xs">
            <span className="font-mono wrap-anywhere text-foreground">{r.name}</span>
            {r.note && <span className="wrap-anywhere text-muted-foreground">{r.note}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

const byName = (a: NamedRow, b: NamedRow) => a.name.localeCompare(b.name);

/** What the action takes, and what it leaves alone with the reason. */
export function AffectedLists({ kind, takes, leaves }: { kind: BulkKind; takes: NamedRow[]; leaves: NamedRow[] }) {
  return (
    <div className="flex flex-col gap-3">
      <NameList heading={`Will be ${bulkWords(kind).verb.done}`} count={countOf(kind, takes.length)} rows={[...takes].sort(byName)} />
      <NameList heading="Left alone" count={countOf(kind, leaves.length)} rows={[...leaves].sort(byName)} />
    </div>
  );
}

/** Everything selected would be left alone: say why, with nothing to confirm. */
export function NothingToDoDialog({ kind, leaves, onClose }: { kind: BulkKind; leaves: NamedRow[]; onClose: () => void }) {
  const { noun, verb } = bulkWords(kind);
  return (
    <ResultsShell title={`Nothing to ${verb.label.toLowerCase()}`} description={`None of the ${noun.many} you selected can be ${verb.done}.`} onClose={onClose}>
      <AffectedLists kind={kind} takes={[]} leaves={leaves} />
    </ResultsShell>
  );
}

/** Stop and restart: the names, then a plain button. */
export function BulkConfirmDialog({
  kind,
  description,
  takes,
  leaves,
  onClose,
  onConfirm,
}: {
  kind: BulkKind;
  description: string;
  takes: NamedRow[];
  leaves: NamedRow[];
  onClose: () => void;
  /** Resolves false when it couldn't start (said in a toast): the dialog stays. */
  onConfirm: () => Promise<boolean>;
}) {
  const [pending, setPending] = useState(false);
  const { verb } = bulkWords(kind);
  if (takes.length === 0) return <NothingToDoDialog kind={kind} leaves={leaves} onClose={onClose} />;
  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {verb.label} {countOf(kind, takes.length)}?
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <AffectedLists kind={kind} takes={takes} leaves={leaves} />
        <DialogFooter>
          <Button variant="ghost" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={pending}
            onClick={async () => {
              setPending(true);
              if (await onConfirm()) onClose();
              else setPending(false);
            }}
          >
            {pending && <Spinner data-icon="inline-start" />}
            {verb.label} {countOf(kind, takes.length)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Removals: every name, and a word to type (the API asks for it too). */
export function BulkRemoveDialog({
  kind,
  description,
  takes,
  leaves,
  force,
  onClose,
  onConfirm,
}: {
  kind: BulkKind;
  description: string;
  takes: NamedRow[];
  leaves: NamedRow[];
  /** Only where it changes something. */
  force?: { label: string; checked: boolean; onChange: (force: boolean) => void } | undefined;
  onClose: () => void;
  /** Throw to say what went wrong in the dialog. */
  onConfirm: () => Promise<void>;
}) {
  const forceId = useId();
  if (takes.length === 0 && !force) return <NothingToDoDialog kind={kind} leaves={leaves} onClose={onClose} />;
  // Nothing without Force: no number to show yet.
  const what = takes.length > 0 ? countOf(kind, takes.length) : bulkWords(kind).noun.many;
  return (
    <ConfirmDestructiveDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Remove ${what}?`}
      description={description}
      confirmName={BULK_REMOVE_WORD}
      actionLabel={`Remove ${what}`}
      disabled={takes.length === 0}
      onConfirm={onConfirm}
    >
      {force && (
        <Field orientation="horizontal">
          <Checkbox id={forceId} checked={force.checked} onCheckedChange={(v) => force.onChange(v === true)} />
          <FieldLabel htmlFor={forceId} className="font-normal">
            {force.label}
          </FieldLabel>
        </Field>
      )}
      <AffectedLists kind={kind} takes={takes} leaves={leaves} />
    </ConfirmDestructiveDialog>
  );
}

/** What came of each item, the ones to look at first. */
function ResultLists({ kind, results }: { kind: BulkKind; results: BulkItemResult[] }) {
  const { verb } = bulkWords(kind);
  const rows = (status: BulkItemResult["status"]) => results.filter((r) => r.status === status).map((r) => ({ key: r.id, name: r.name, note: r.reason }));
  const groups = [
    { heading: "Failed", rows: rows("failed") },
    { heading: "Skipped", rows: rows("skipped") },
    { heading: verb.did.replace(/ the risk of$/, ""), rows: rows("done") },
  ];
  return (
    <div className="flex flex-col gap-3">
      {groups.map((g) => (
        <NameList key={g.heading} heading={g.heading} count={countOf(kind, g.rows.length)} rows={g.rows} />
      ))}
    </div>
  );
}

function ResultsShell({ title, description, onClose, children }: { title: string; description: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Findings and users: answered at once. */
export function BulkResultsDialog({ kind, counts, results, onClose }: { kind: BulkKind; counts: BulkCounts; results: BulkItemResult[]; onClose: () => void }) {
  const outcome = bulkOutcome(kind, counts);
  return (
    <ResultsShell title={outcome.title} description={outcome.description ?? "Nothing was left out."} onClose={onClose}>
      <ResultLists kind={kind} results={results} />
    </ResultsShell>
  );
}

/** A job on Docker resources: fills up while it runs. */
export function BulkJobDialog({ envId, jobId, onClose }: { envId: string; jobId: string; onClose: () => void }) {
  const { data: job, error } = useQuery(bulkJobQuery(envId, jobId));
  if (!job) {
    return (
      <ResultsShell
        title={error ? "No results to show" : "Loading the results…"}
        description={
          !error
            ? "Reading what came of each item."
            : isJobGone(error)
              ? "Rampart keeps the results of the latest bulk action only, until it restarts. The audit log has a row for every item."
              : "Couldn't read the results. Try again in a moment."
        }
        onClose={onClose}
      >
        {null}
      </ResultsShell>
    );
  }
  const running = job.status === "running";
  const outcome = bulkOutcome(job.kind, job.counts, job.total);
  return (
    <ResultsShell
      title={running ? bulkDoing(job.kind, job.total) : outcome.title}
      description={running ? `${bulkProgress(job)} done so far.` : (outcome.description ?? "Nothing was left out.")}
      onClose={onClose}
    >
      <ResultLists kind={job.kind} results={job.results ?? []} />
    </ResultsShell>
  );
}
