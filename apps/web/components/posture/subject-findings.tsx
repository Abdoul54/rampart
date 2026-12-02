"use client";

import { Spinner } from "@bulkhead/ui/components/spinner";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { type FindingFilters, findingsQuery } from "@/lib/posture";
import { FindingSheet } from "./finding-sheet";
import { FindingRows, ScoreLine } from "./parts";

const LIVE = ["open", "accepted"] as const;

/**
 * Findings for one container or one stack: score line, open and accepted
 * rows, and the finding panel in place.
 */
export function SubjectFindings({
  envId,
  filter,
  label,
  showSubject,
}: {
  envId: string;
  filter: Pick<FindingFilters, "container" | "stack">;
  label: string;
  showSubject: boolean;
}) {
  const filters: FindingFilters = { ...filter, status: [...LIVE] };
  const { data, isPending, error } = useQuery(findingsQuery(envId, filters));
  const [open, setOpen] = useState<string | null>(null);
  const postureHref = `/env/${envId}/posture${filter.stack ? `?stack=${encodeURIComponent(filter.stack)}` : ""}`;

  if (isPending) {
    return (
      <div className="flex items-center gap-2 px-4 py-6 text-sm text-muted-foreground">
        <Spinner /> Loading findings…
      </div>
    );
  }
  if (error || !data) return <p className="px-4 py-6 text-sm text-severity-critical">Couldn&apos;t load findings.</p>;

  return (
    <div>
      {data.score && <ScoreLine score={data.score} label={label} />}
      <FindingRows
        findings={data.findings}
        onOpen={(f) => setOpen(f.id)}
        showSubject={showSubject}
        empty="No open findings. Fixed and removed ones are on the Posture page."
      />
      <p className="px-4 py-3 text-xs text-muted-foreground">
        <Link href={postureHref} className="underline-offset-2 hover:text-foreground hover:underline">
          All findings on the Posture page
        </Link>
      </p>
      <FindingSheet envId={envId} findingId={open} onClose={() => setOpen(null)} />
    </div>
  );
}
