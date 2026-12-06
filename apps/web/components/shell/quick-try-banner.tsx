"use client";

import { COMPOSE_INSTALL_URL, QUICK_TRY_NOTE } from "@rampart/policy";
import { useMe } from "@/lib/permissions";

/**
 * Started with the quick-try `docker run` (Docker socket mounted into Rampart's
 * own container, no socket proxy): a persistent strip on every page. Posture
 * shows the same note on the findings that setup has.
 */
export function QuickTryBanner() {
  const { dockerAccess } = useMe();
  if (dockerAccess !== "direct-socket") return null;
  return (
    <div role="status" className="flex min-h-9 shrink-0 items-center justify-between gap-4 border-b border-row-divider px-4 py-1.5 text-xs touch:min-h-11 text-muted-foreground">
      <span className="md:truncate">{QUICK_TRY_NOTE}</span>
      <a
        href={COMPOSE_INSTALL_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="shrink-0 text-foreground underline decoration-primary underline-offset-4 hover:decoration-2"
      >
        Compose install
      </a>
    </div>
  );
}
