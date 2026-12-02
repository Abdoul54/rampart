"use client";

import type { StackJob } from "@bulkhead/shared";
import { useQueryClient } from "@tanstack/react-query";
import { JobOutput } from "@/components/jobs/job-output";
import { stackKeys } from "@/lib/stacks";
import { JobLabel } from "./status";

/**
 * Follows the latest job's output. Output lives only in the API's memory (it
 * can hold secrets from the compose file), so after a restart there is none.
 */
export function OutputTab({ envId, stackId, jobId }: { envId: string; stackId: string; jobId: string | null }) {
  const queryClient = useQueryClient();
  if (!jobId) {
    return (
      <p className="px-4 py-6 text-sm text-muted-foreground">
        No operation has run since Bulkhead started. Output is kept in memory only, for the latest operation.
      </p>
    );
  }
  return (
    <JobOutput
      // Keyed by job so a new operation reconnects.
      key={jobId}
      path={`/ws/environments/${envId}/stacks/${stackId}/output`}
      label="Operation output"
      status={(job) => <JobLabel job={job as StackJob} />}
      onFinished={() => void queryClient.invalidateQueries({ queryKey: stackKeys.all(envId) })}
      className="h-[calc(100vh-15rem)] min-h-80"
    />
  );
}
