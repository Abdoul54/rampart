"use client";

import type { AuditEntryView } from "@rampart/shared";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@rampart/ui/components/sheet";
import { actorLabel, auditJobLogHref, legacyRuleId, targetLabel } from "@/lib/audit";
import { useCan } from "@/lib/permissions";
import { DroppedNote, JobLogLink, OutcomeLabel } from "./entry-row";

function Field({ label, children, mono }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex min-h-9 items-start gap-4 border-b border-row-divider px-4 py-2 text-sm">
      <dt className="w-24 shrink-0 text-muted-foreground">{label}</dt>
      <dd className={mono ? "min-w-0 font-mono text-xs break-all text-foreground" : "min-w-0 text-foreground"}>{children}</dd>
    </div>
  );
}

/** Full details of one audit entry, in a side panel. */
export function AuditEntrySheet({ entry, onClose }: { entry: AuditEntryView | null; onClose: () => void }) {
  const canReadOutput = useCan("stacks:operate", entry?.envId ?? null);
  return (
    <Sheet open={entry !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="right" className="w-full gap-0 overflow-x-hidden overflow-y-auto p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
        {entry && (
          <>
            <SheetHeader className="border-b border-border px-4 py-3">
              <SheetTitle className="font-mono text-sm">{entry.action}</SheetTitle>
              <SheetDescription>
                Entry #{entry.seq} · {new Date(entry.createdAt).toLocaleString()}
              </SheetDescription>
            </SheetHeader>
            <dl>
              <Field label="Time" mono>
                {entry.createdAt}
              </Field>
              <Field label="Actor">
                {actorLabel(entry.actor)}
                {entry.actor.kind === "user" && entry.actor.email && <span className="text-muted-foreground"> · {entry.actor.email}</span>}
              </Field>
              <Field label="Outcome">
                <span className="flex items-center gap-2">
                  <OutcomeLabel outcome={entry.outcome} />
                  <DroppedNote dropped={entry.dropped} />
                </span>
              </Field>
              <Field label="Target" mono>
                {targetLabel(entry) ?? "—"}
                {entry.targetRef && <div className="text-muted-foreground">{entry.targetRef}</div>}
                {legacyRuleId(entry) && (
                  <div className="font-sans text-muted-foreground">Recorded as {legacyRuleId(entry)}, the rule&apos;s id before the rename to Rampart.</div>
                )}
              </Field>
              <Field label="Environment">{entry.envName ?? entry.envId ?? "—"}</Field>
              {auditJobLogHref(entry) && canReadOutput && (
                <Field label="Output">
                  <span className="flex items-center gap-2">
                    <JobLogLink entry={entry} className="text-sm" />
                    <span className="text-xs text-muted-foreground">kept for the stack&apos;s last 10 operations</span>
                  </span>
                </Field>
              )}
              <Field label="IP" mono>
                {entry.ip ?? "—"}
              </Field>
              <Field label="Hash" mono>
                {entry.hash}
              </Field>
              <Field label="Prev hash" mono>
                {entry.prevHash}
              </Field>
            </dl>
            <div className="px-4 pt-3 pb-1 text-xs text-muted-foreground">Metadata (as recorded)</div>
            <pre className="mx-4 mb-4 overflow-x-auto rounded-md border border-border bg-background p-3 font-mono text-xs leading-5 text-foreground">
              {JSON.stringify(entry.metadata, null, 2)}
            </pre>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
