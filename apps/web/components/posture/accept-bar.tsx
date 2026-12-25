"use client";

import { SECRET_RULE_ID } from "@rampart/policy";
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
import { type Problem, resultByProblem } from "@/lib/problems";
import type { Selection } from "@/lib/selection";
import { ONLY_THESE_SECRETS, useAcceptFields } from "./accept-fields";

/** Only an open finding can be accepted (the API skips the others too): of a problem in an image, the services still open. */
const openOf = (p: Problem) => p.members.filter((f) => f.status === "open");
const skip = (p: Problem) => (openOf(p).length ? null : `Already ${p.lead.status}`);
const rowOf = (p: Problem): NamedRow => ({
  key: p.key,
  name: `${p.lead.ruleId} ${p.image ?? p.lead.subject}`,
  note: [SEVERITY_LABEL[p.lead.severity], p.lead.title, ...(p.image ? [openOf(p).map((f) => f.subject).join(", ")] : [])].join(" · "),
});

function AcceptManyDialog({ envId, problems, onClose, onDone }: { envId: string; problems: Problem[]; onClose: () => void; onDone: () => void }) {
  const queryClient = useQueryClient();
  const bulk = useBulk();
  const accept = useAcceptFields();
  const [pending, setPending] = useState(false);
  const { takes, leaves } = partition(problems, skip);
  const left = leaves.map((l) => ({ ...rowOf(l.item), note: l.reason }));

  async function submit() {
    const body = accept.read();
    if (!body) return;
    setPending(true);
    try {
      const result = await acceptFindings(envId, { ids: takes.flatMap((p) => openOf(p).map((f) => f.id)), ...body });
      void queryClient.invalidateQueries({ queryKey: postureKeys.all(envId) });
      onDone();
      bulk.report("findings.accept", resultByProblem(result, takes));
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
            {takes.length === 1
              ? "It stops counting against the score until the acceptance expires. Then it reopens if it's still violated."
              : "They stop counting against the score until the acceptance expires. Then they reopen if they're still violated."}{" "}
            The reason is kept in the audit log, for each one.
            {takes.some((p) => p.image) && " For a problem in an image, that covers the services using it now: one that starts using it later shows as open."}
            {takes.some((p) => p.lead.ruleId === SECRET_RULE_ID) && ` ${ONLY_THESE_SECRETS}`}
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
export function AcceptBar({ envId, selection, problems }: { envId: string; selection: Selection; /** The rows on screen. */ problems: Problem[] }) {
  const [asking, setAsking] = useState<Problem[] | null>(null);
  return (
    <>
      <BulkBar
        of="findings"
        selection={selection}
        shown={problems.map((p) => p.key)}
        actions={[
          {
            label: "Accept risk…",
            icon: <ShieldCheckIcon data-icon="inline-start" />,
            onClick: () => setAsking(problems.filter((p) => selection.ids.has(p.key))),
          },
        ]}
      />
      {asking && (
        <AcceptManyDialog
          envId={envId}
          problems={asking}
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
