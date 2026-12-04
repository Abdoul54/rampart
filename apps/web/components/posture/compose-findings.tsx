"use client";

import { RULES_BY_ID } from "@rampart/policy";
import { type ComposeCheckResult, FINDING_SEVERITIES } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { Spinner } from "@rampart/ui/components/spinner";
import { useState } from "react";
import { CountsText, SeverityLabel } from "./parts";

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
                  className="grid w-full grid-cols-[4.5rem_minmax(0,1fr)_auto] items-start gap-3 px-3 py-2 text-left text-xs outline-none hover:bg-group-header focus-visible:bg-group-header"
                >
                  <SeverityLabel severity={f.severity} />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="shrink-0 font-mono text-muted-foreground">{f.ruleId}</span>
                      <span className="truncate text-foreground">{f.title}</span>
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

/** Pre-deploy check: warn-only. Deploying acknowledges the findings shown, and the audit row records how many. */
export function PreDeployDialog({
  title,
  result,
  error,
  onCancel,
  onDeploy,
  actionLabel,
}: {
  title: string;
  /** null while the check runs. */
  result: ComposeCheckResult | null;
  error: string | null;
  onCancel: () => void;
  onDeploy: (acknowledged: number) => Promise<void> | void;
  actionLabel: string;
}) {
  const [pending, setPending] = useState(false);
  const n = result?.findings.length ?? 0;
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {result
              ? `The policy found ${n} finding${n === 1 ? "" : "s"} in this compose file. Deploying is allowed; the audit log records that you saw ${n === 1 ? "it" : "them"}.`
              : error
                ? "The pre-deploy check failed."
                : "Checking the compose file against the policy…"}
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <ComposeFindingList result={result} />
        ) : error ? (
          <p className="text-sm text-severity-critical">{error}</p>
        ) : (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> Checking…
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            disabled={!result || pending}
            onClick={async () => {
              setPending(true);
              try {
                await onDeploy(n);
              } finally {
                setPending(false);
              }
            }}
          >
            {pending && <Spinner data-icon="inline-start" />}
            {actionLabel} anyway ({n} finding{n === 1 ? "" : "s"})
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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
          <p className="text-sm text-severity-critical">{error}</p>
        ) : (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> Checking…
          </div>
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
