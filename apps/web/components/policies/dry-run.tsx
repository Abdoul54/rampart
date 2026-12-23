"use client";

import type { PolicySpec } from "@rampart/policy";
import type { PolicyDryRun } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Spinner } from "@rampart/ui/components/spinner";
import { ErrorText } from "@rampart/ui/components/notice-text";
import Link from "next/link";
import { useState } from "react";
import { SeverityLabel } from "@/components/posture/parts";
import { RelativeTime } from "@/components/relative-time";
import { ApiRequestError } from "@/lib/api/errors";
import { policyApi } from "@/lib/policies";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * "What would be blocked right now": every managed stack as if deployed now,
 * and the running containers the policy would flag, in block mode. Reads only.
 */
export function DryRunPanel({ envId, envName, policy }: { envId: string; envName?: string; policy: { policyId: string } | { spec: PolicySpec } }) {
  const [result, setResult] = useState<PolicyDryRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const key = JSON.stringify(policy);
  const [ranFor, setRanFor] = useState<string | null>(null);
  const stale = result !== null && ranFor !== key;

  async function run() {
    setPending(true);
    setError(null);
    try {
      setResult(await policyApi.dryRun(envId, policy, true));
      setRanFor(key);
    } catch (e) {
      setError(e instanceof ApiRequestError ? (e.issues?.map((i) => i.message).join("; ") ?? e.message) : "The dry run failed");
    } finally {
      setPending(false);
    }
  }

  const blocked = result?.stacks.filter((s) => s.gate?.blocked || s.error) ?? [];
  return (
    <section aria-label="Dry run" className="flex flex-col gap-2 rounded-md border border-border p-3 text-xs">
      <div className="flex items-center gap-3">
        <span className="text-foreground">
          What this policy would block{envName ? <> in <span className="font-mono">{envName}</span></> : null} right now, in block mode.
        </span>
        <Button size="xs" variant="secondary" className="ml-auto" disabled={pending} onClick={() => void run()}>
          {pending && <Spinner data-icon="inline-start" />}
          {result ? "Run again" : "Dry run"}
        </Button>
      </div>
      {error && <ErrorText>{error}</ErrorText>}
      {result && (
        <div className={stale ? "opacity-60" : undefined}>
          <p className="text-muted-foreground">
            {stale && "Changed since this run. "}
            <span className="text-foreground tabular-nums">{plural(result.counts.stacksBlocked, "stack")}</span> of {result.stacks.length} blocked on deploy ·{" "}
            <span className="text-foreground tabular-nums">{plural(result.counts.subjectsFlagged, "running container")}</span> flagged (
            {plural(result.counts.findingsFlagged, "finding")}). Nothing is stopped.{" "}
            {result.evaluatedAt && (
              <>
                Containers as evaluated <RelativeTime iso={result.evaluatedAt} />.
              </>
            )}
          </p>
          {(blocked.length > 0 || result.subjects.length > 0) && (
            <ul className="mt-2 max-h-56 overflow-y-auto rounded-md border border-border">
              {blocked.map((s) => (
                <li key={s.id} className="border-b border-row-divider px-3 py-1.5 last:border-b-0">
                  <span className="flex items-baseline gap-2">
                    <span className="text-muted-foreground">Stack</span>
                    <Link href={`/env/${result.environment.id}/stacks/${s.id}`} className="font-mono text-foreground underline decoration-primary underline-offset-4">
                      {s.name}
                    </Link>
                    {s.error && <span className="text-muted-foreground">couldn&apos;t be checked: {s.error}</span>}
                  </span>
                  {s.gate?.items
                    .filter((i) => i.status === "blocking")
                    .map((i) => (
                      <span key={i.key} className="grid grid-cols-[5rem_minmax(0,1fr)_auto] gap-3 pl-3">
                        {i.severity ? <SeverityLabel severity={i.severity} /> : <span className="text-muted-foreground">Unscanned</span>}
                        <span className="truncate text-foreground">
                          {i.ruleId && <span className="font-mono text-muted-foreground">{i.ruleId} </span>}
                          {i.title}
                        </span>
                        <span className="font-mono text-muted-foreground">{i.service}</span>
                      </span>
                    ))}
                </li>
              ))}
              {result.subjects.map((s) => (
                <li key={s.subject} className="border-b border-row-divider px-3 py-1.5 last:border-b-0">
                  <span className="flex items-baseline gap-2">
                    <span className="text-muted-foreground">Running</span>
                    <span className="font-mono text-foreground">{s.subject}</span>
                  </span>
                  {s.items.map((i) => (
                    <span key={i.key} className="grid grid-cols-[5rem_minmax(0,1fr)] gap-3 pl-3">
                      {i.severity && <SeverityLabel severity={i.severity} />}
                      <span className="truncate text-foreground">
                        <span className="font-mono text-muted-foreground">{i.ruleId} </span>
                        {i.title}
                      </span>
                    </span>
                  ))}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
