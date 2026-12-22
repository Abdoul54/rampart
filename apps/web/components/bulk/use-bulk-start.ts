"use client";

import type { BulkInput, BulkOperation } from "@rampart/shared";
import { toast } from "@rampart/ui/components/toast";
import { useBulk } from "@/components/bulk/provider";
import { bulkWords } from "@/lib/bulk";

/** Start a bulk action and say so when it couldn't (another one is running, no access any more). Resolves whether it started. */
export function useBulkStart(envId: string) {
  const bulk = useBulk();
  return async (operation: BulkOperation, input: BulkInput): Promise<boolean> => {
    try {
      await bulk.start(envId, operation, input);
      return true;
    } catch (e) {
      const { noun, verb } = bulkWords(operation);
      toast.add({ type: "error", title: `Couldn't ${verb.label.toLowerCase()} the ${noun.many}`, description: e instanceof Error ? e.message : undefined });
      return false;
    }
  };
}
