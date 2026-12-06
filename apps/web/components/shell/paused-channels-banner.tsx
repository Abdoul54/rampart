"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCan } from "@/lib/permissions";
import { notificationSettingsQuery } from "@/lib/notifications";

function Banner() {
  const pathname = usePathname();
  const { data } = useQuery(notificationSettingsQuery());
  const paused = data?.pausedChannels ?? 0;
  // The notifications pages say it themselves.
  if (!paused || pathname.startsWith("/settings/notifications")) return null;
  return (
    <div role="status" className="flex min-h-9 shrink-0 items-center justify-between gap-4 border-b border-row-divider px-4 py-1.5 text-xs touch:min-h-11 text-foreground">
      <span className="md:truncate">
        {paused === 1 ? "A notification channel is" : `${paused} notification channels are`} paused after repeated failed deliveries: nothing is sent to{" "}
        {paused === 1 ? "it" : "them"}.
      </span>
      <Link href="/settings/notifications" className="shrink-0 underline decoration-primary underline-offset-4 hover:decoration-2">
        Review
      </Link>
    </div>
  );
}

/** Channels auto-paused after repeated failures: a strip on every page for those who can resume them. */
export function PausedChannelsBanner() {
  return useCan("notifications:manage") ? <Banner /> : null;
}
