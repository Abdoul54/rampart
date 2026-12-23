"use client";

import type { Finding } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { Spinner } from "@rampart/ui/components/spinner";
import { useQueryClient } from "@tanstack/react-query";
import { ShieldCheckIcon } from "lucide-react";
import { useState } from "react";
import { BulkBar } from "@/components/bulk/bar";
import { NameList, type NamedRow, NothingToDoDialog } from "@/components/bulk/dialogs";
import { useBulk } from "@/components/bulk/provider";
import { ApiRequestError } from "@/lib/api/errors";
import { acceptFindings, countOf, partition } from "@/lib/bulk";
import { postureKeys, SEVERITY_LABEL } from "@/lib/posture";
import type { Selection } from "@/lib/selection";
import { useAcceptFields } from "./accept-fields";

/** Only an open finding can be accepted (the API skips the others too). */
const skip = (f: Finding) => (f.status === "open" ? null : `Already ${f.status}`);
const rowOf = (f: Finding): NamedRow => ({ key: f.id, name: `${f.ruleId} ${f.subject}`, note: `${SEVERITY_LABEL[f.severity]} · ${f.title}` });

function AcceptManyDialog({ envId, findings, onClose, onDone }: { envId: string; findings: Finding[]; onClose: () => void; onDone: () => void }) {
  const queryClient = useQueryClient();
  const bulk = useBulk();
  const accept = useAcceptFields();
  const [pending, setPending] = useState(false);
  const { takes, leaves } = partition(findings, skip);
  const left = leaves.map((l) => ({ ...rowOf(l.item), note: l.reason }));

  async function submit() {
    const body = accept.read();
    if (!body) return;
    setPending(true);
    try {
      const result = await acceptFindings(envId, { ids: takes.map((f) => f.id), ...body });
      void queryClient.invalidateQueries({ queryKey: postureKeys.all(envId) });
      onDone();
      bulk.report("findings.accept", result);
    } catch (e) {
      accept.fail(e instanceof ApiRequestError ? e.message : "Couldn't accept the risks");
      setPending(false);
    }
  }

  if (takes.length === 0) return <NothingToDoDialog kind="findings.accept" leaves={left} onClose={onClose} />;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Accept the risk of {countOf("findings.accept", takes.length)}</DialogTitle>
          <DialogDescription>
            They stop counting against the score until the acceptance expires. Then they reopen if they&apos;re still violated. The reason is kept in the audit log, for each one.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <NameList heading="Will be accepted" count={countOf("findings.accept", takes.length)} rows={takes.map(rowOf)} />
          <NameList heading="Left alone" count={countOf("findings.accept", leaves.length)} rows={left} />
        </div>
        {accept.fields}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={pending}>
            {pending && <Spinner data-icon="inline-start" />}
            Accept {countOf("findings.accept", takes.length)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Accept the risk of the findings picked in the list: one reason and one expiry for all. */
export function AcceptBar({ envId, selection, findings }: { envId: string; selection: Selection; /** The findings on screen. */ findings: Finding[] }) {
  const [asking, setAsking] = useState<Finding[] | null>(null);
  return (
    <>
      <BulkBar
        of="findings"
        selection={selection}
        shown={findings.map((f) => f.id)}
        actions={[
          {
            label: "Accept risk…",
            icon: <ShieldCheckIcon data-icon="inline-start" />,
            onClick: () => setAsking(findings.filter((f) => selection.ids.has(f.id))),
          },
        ]}
      />
      {asking && (
        <AcceptManyDialog
          envId={envId}
          findings={asking}
          onClose={() => setAsking(null)}
          onDone={() => {
            setAsking(null);
            selection.clear();
          }}
        />
      )}
    </>
  );
}
