"use client";

import type { UserNotice } from "@rampart/shared";
import { toast } from "@rampart/ui/components/toast";
import { useMutation } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useMe } from "./permissions";
import { accountApi } from "./users";
import { reportError } from "./report-error";

/**
 * A one-time note for this user: whether to show it, and dismissing it for
 * good (the server keeps that, so it stays gone on their other devices too).
 * It goes at once; if the request fails, it comes back and says why.
 */
export function useNotice(notice: UserNotice): { open: boolean; dismiss: () => void } {
  const { notices } = useMe();
  const router = useRouter();
  const dismissal = useMutation({
    mutationFn: () => accountApi.dismissNotice(notice),
    onSuccess: () => router.refresh(),
    onError: (e) => reportError("Couldn't dismiss the note", e),
  });
  return {
    open: notices.includes(notice) && !dismissal.isPending && !dismissal.isSuccess,
    dismiss: () => dismissal.mutate(),
  };
}
