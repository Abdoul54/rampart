"use client";

import type { BulkCounts, BulkInput, BulkItem, BulkItemResult, BulkOperation, BulkResult, ContainerAction } from "@rampart/shared";
import { toast } from "@rampart/ui/components/toast";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ApiRequestError } from "@/lib/api/errors";
import { type BulkKind, bulkJobQuery, bulkKeys, bulkOutcome, bulkWords, inFlightIds, isJobGone, startBulk } from "@/lib/bulk";
import { BulkJobDialog, BulkResultsDialog } from "./dialogs";

interface Bulk {
  /** Start a bulk action on Docker resources and follow it across pages. Throws when it couldn't start. */
  start: (envId: string, operation: BulkOperation, input: BulkInput) => Promise<void>;
  /** Say what came of one that answered at once (findings, users). */
  report: (kind: BulkKind, result: BulkResult) => void;
  /** Open a job's per-item results. */
  show: (envId: string, jobId: string) => void;
  /** What a bulk action is doing to this container right now, if anything. */
  transit: (containerId: string) => ContainerAction | null;
}

const Ctx = createContext<Bulk | null>(null);

export function useBulk(): Bulk {
  const bulk = useContext(Ctx);
  if (!bulk) throw new Error("useBulk() outside BulkProvider");
  return bulk;
}

/** A job started in this tab. */
interface Followed {
  envId: string;
  jobId: string;
  operation: BulkOperation;
  items: BulkItem[];
  /** Results the lists already show: a row says "Stopping…" until its new state is on screen. */
  settled: BulkItemResult[];
}

type Showing = { envId: string; jobId: string } | { kind: BulkKind; result: BulkResult };

/** A partial result stays up long enough to be read and opened. */
const PARTIAL_TOAST_MS = 12_000;

const TRANSIT: Partial<Record<BulkOperation, ContainerAction>> = {
  "containers.start": "start",
  "containers.stop": "stop",
  "containers.restart": "restart",
};

/** Follows bulk actions wherever the user goes, says what came of them, and shows each item's result. */
export function BulkProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const [followed, setFollowed] = useState<Followed[]>([]);
  const [showing, setShowing] = useState<Showing | null>(null);
  const showingRef = useRef(showing);
  showingRef.current = showing;
  const jobs = useQueries({ queries: followed.map((f) => bulkJobQuery(f.envId, f.jobId)) });

  const announce = useCallback((kind: BulkKind, counts: BulkCounts, open: () => void, total?: number) => {
    const outcome = bulkOutcome(kind, counts, total);
    toast.add({
      type: outcome.type,
      title: outcome.title,
      ...(outcome.description
        ? { description: outcome.description, timeout: PARTIAL_TOAST_MS, actionProps: { children: "View results", onClick: open } }
        : {}),
    });
  }, []);

  // Results came in: show the rows' new state, then let go of their "Stopping…".
  const seen = useRef(new Map<string, string>());
  useEffect(() => {
    followed.forEach((f, i) => {
      const { data: job, error } = jobs[i] ?? {};
      const gone = isJobGone(error);
      if (!job && !gone) return;
      const done = gone || (job && job.status !== "running");
      const mark = gone ? "gone" : `${job?.status}:${job?.results?.length ?? 0}`;
      if (seen.current.get(f.jobId) === mark) return;
      seen.current.set(f.jobId, mark);

      const changed = (key: readonly unknown[]) => key[1] === f.envId && key[0] !== "bulk";
      const refreshed = done
        ? // Removing one kind of resource changes what the others are used by: refresh the whole environment.
          queryClient.invalidateQueries({ predicate: (q) => changed(q.queryKey) })
        : queryClient.invalidateQueries({ queryKey: [f.operation.split(".")[0], f.envId, "list"] });
      void refreshed
        .catch(() => {})
        .then(() =>
          setFollowed((list) => (done ? list.filter((x) => x.jobId !== f.jobId) : list.map((x) => (x.jobId === f.jobId ? { ...x, settled: job?.results ?? [] } : x)))),
        );

      if (!done) return;
      void queryClient.invalidateQueries({ queryKey: bulkKeys.latest(f.envId) });
      if (gone) {
        toast.add({
          type: "warning",
          title: "Lost track of a bulk action",
          description:
            error instanceof ApiRequestError && error.status === 403
              ? "You no longer have access to this environment."
              : `Rampart restarted while ${bulkWords(f.operation).verb.doing.toLowerCase()} ${bulkWords(f.operation).noun.many}. The audit log says what was done.`,
          timeout: PARTIAL_TOAST_MS,
        });
        return;
      }
      const open = showingRef.current;
      // Already on screen: the dialog says it.
      if (job && !(open && "jobId" in open && open.jobId === f.jobId)) {
        announce(job.kind, job.counts, () => setShowing({ envId: f.envId, jobId: f.jobId }), job.total);
      }
    });
  }, [followed, jobs, queryClient, announce]);

  const working = useMemo(() => {
    const map = new Map<string, ContainerAction>();
    for (const f of followed) {
      const action = TRANSIT[f.operation];
      if (action) for (const id of inFlightIds(f.items, f.settled)) map.set(id, action);
    }
    return map;
  }, [followed]);

  const value = useMemo<Bulk>(
    () => ({
      start: async (envId, operation, input) => {
        const job = await startBulk(envId, operation, input);
        // The Activity island shows it at once, without waiting for its next poll.
        queryClient.setQueryData(bulkKeys.latest(envId), job);
        setFollowed((list) => [...list, { envId, jobId: job.id, operation, items: input.items, settled: [] }]);
      },
      report: (kind, result) => announce(kind, result.counts, () => setShowing({ kind, result })),
      show: (envId, jobId) => setShowing({ envId, jobId }),
      transit: (id) => working.get(id) ?? null,
    }),
    [queryClient, announce, working],
  );

  return (
    <Ctx.Provider value={value}>
      {children}
      {showing &&
        ("jobId" in showing ? (
          <BulkJobDialog key={showing.jobId} envId={showing.envId} jobId={showing.jobId} onClose={() => setShowing(null)} />
        ) : (
          <BulkResultsDialog kind={showing.kind} counts={showing.result.counts} results={showing.result.results} onClose={() => setShowing(null)} />
        ))}
    </Ctx.Provider>
  );
}
