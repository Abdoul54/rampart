"use client";

import type { BulkInput, BulkOperation } from "@rampart/shared";
import { toast } from "@rampart/ui/components/toast";
import { useBulk } from "@/components/bulk/provider";
import { bulkWords } from "@/lib/bulk";
import { reportError } from "@/lib/report-error";

/** Start a bulk action and say so when it couldn't (another one is running, no access any more). Resolves whether it started. */
export function useBulkStart(envId: string) {
  const bulk = useBulk();
  return async (operation: BulkOperation, input: BulkInput): Promise<boolean> => {
    try {
      await bulk.start(envId, operation, input);
      return true;
    } catch (e) {
      const { noun, verb } = bulkWords(operation);
      reportError(`Couldn't ${verb.label.toLowerCase()} the ${noun.many}`, e);
      return false;
    }
  };
}
