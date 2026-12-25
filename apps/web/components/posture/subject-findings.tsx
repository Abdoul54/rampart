"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { type FindingFilters, findingsQuery } from "@/lib/posture";
import { problemsOf } from "@/lib/problems";
import { FindingSheet } from "./finding-sheet";
import { FindingRows, FindingRowsSkeleton, ScoreLine } from "./parts";
import { ErrorText } from "@rampart/ui/components/notice-text";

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
    return <FindingRowsSkeleton showSubject={showSubject} label="Loading findings" />;
  }
  if (error || !data) return <ErrorText className="px-4 py-6 text-sm">Couldn&apos;t load findings.</ErrorText>;

  return (
    <div>
      {data.score && <ScoreLine score={data.score} label={label} />}
      <FindingRows
        problems={problemsOf(data.findings)}
        onOpen={setOpen}
        showSubject={showSubject}
        empty="No open findings. Fixed and removed ones are on the Posture page."
      />
      <p className="px-4 py-3 text-xs text-muted-foreground">
        <Link href={postureHref} className="underline-offset-2 hover:text-foreground hover:underline">
          All findings on the Posture page
        </Link>
      </p>
      <FindingSheet envId={envId} findingId={open} onSelect={setOpen} onClose={() => setOpen(null)} />
    </div>
  );
}
