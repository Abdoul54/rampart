"use client";

import { RULES_BY_ID } from "@rampart/policy";
import { type ComposeCheckResult, FINDING_SEVERITIES } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { ErrorText } from "@rampart/ui/components/notice-text";
import { FOCUS_ROW } from "@rampart/ui/lib/focus";
import { cn } from "@rampart/ui/lib/utils";
import { useState } from "react";
import { gateSummary } from "@/components/policies/gate-dialog";
import { CountsText, SeverityLabel } from "./parts";
import { ListSkeleton } from "@/components/skeletons";

const rank = (s: string) => FINDING_SEVERITIES.indexOf(s as (typeof FINDING_SEVERITIES)[number]);

/** What the compose rules say about a file: one row per finding, worst first, remediation on demand. */
export function ComposeFindingList({ result }: { result: ComposeCheckResult }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const findings = [...result.findings].sort((a, b) => rank(a.severity) - rank(b.severity) || a.service.localeCompare(b.service));
  return (
    <div className="flex flex-col gap-3">
      <CountsText counts={result.counts} />
      {findings.length > 0 && (
        <ul aria-label="Compose findings" className="max-h-80 overflow-y-auto rounded-md border border-border">
          {findings.map((f) => {
            const key = `${f.service}:${f.ruleId}`;
            const rule = RULES_BY_ID.get(f.ruleId);
            const open = expanded === key;
            return (
              <li key={key} className="border-b border-border last:border-b-0">
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setExpanded(open ? null : key)}
                  className={cn("grid w-full grid-cols-[4.5rem_minmax(0,1fr)_auto] items-start gap-3 px-3 py-2 text-left text-xs hover:bg-group-header", FOCUS_ROW)}
                >
                  <SeverityLabel severity={f.severity} />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="shrink-0 font-mono text-muted-foreground">{f.ruleId}</span>
                      <span className="truncate text-foreground">{f.title}</span>
                      {f.accepted && <span className="shrink-0 text-muted-foreground">· accepted</span>}
                    </span>
                    <span className="break-words font-mono text-muted-foreground">{f.detail}</span>
                    {f.exception && (
                      <span className="text-muted-foreground">
                        Documented exception: {f.exception}
                        {f.exceptionLink && (
                          <>
                            {" "}
                            <a href={f.exceptionLink} target="_blank" rel="noopener noreferrer" className="text-foreground underline decoration-primary underline-offset-4">
                              Compose install
                            </a>
                          </>
                        )}
                      </span>
                    )}
                  </span>
                  <span className="font-mono text-muted-foreground">{f.service}</span>
                </button>
                {open && rule && (
                  <div className="flex flex-col gap-2 px-3 pb-3 text-xs">
                    <p className="text-foreground">
                      {rule.summary} <span className="text-muted-foreground">{rule.description}</span>
                    </p>
                    <p className="text-foreground">{rule.remediation.text}</p>
                    <pre className="overflow-x-auto rounded-md border border-border bg-background p-2 font-mono leading-5 text-foreground">{rule.remediation.compose}</pre>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {result.imagesUnknown.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Not on this host yet, so their user and healthcheck are judged after deploy:{" "}
          <span className="font-mono text-foreground">{result.imagesUnknown.join(", ")}</span>.
        </p>
      )}
    </div>
  );
}

/** "Check compose" in the editor: the same rules, on the draft, without deploying. */
export function ComposeCheckDialog({ result, error, onClose }: { result: ComposeCheckResult | null; error: string | null; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Compose check</DialogTitle>
          <DialogDescription>
            The posture rules, run on this draft with its .env. Nothing is saved or deployed. Fix what you can; the rest shows again before you deploy.
          </DialogDescription>
        </DialogHeader>
        {result && <p className="text-sm text-foreground">{gateSummary(result)}</p>}
        {result ? (
          result.findings.length ? (
            <ComposeFindingList result={result} />
          ) : (
            <div className="flex flex-col gap-2">
              <p className="text-sm text-foreground">No findings: the file passes every compose rule.</p>
              {result.imagesUnknown.length > 0 && <ComposeFindingList result={result} />}
            </div>
          )
        ) : error ? (
          <ErrorText className="text-sm">{error}</ErrorText>
        ) : (
          <ListSkeleton label="Checking the compose file" rows={3} columns={2} grid="grid-cols-[4.5rem_minmax(0,1fr)]" className="rounded-md border border-border" />
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
