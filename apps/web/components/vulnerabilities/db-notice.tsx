"use client";

import type { TrivyDbStatus } from "@rampart/shared";
import { Spinner } from "@rampart/ui/components/spinner";
import { useQuery } from "@tanstack/react-query";
import { RelativeTime } from "@/components/relative-time";
import { useMe } from "@/lib/permissions";
import { scannerStatusQuery } from "@/lib/vulnerabilities";

/**
 * What the scanner is waiting on, said plainly: which database is
 * downloading, roughly how big and how long, and since when. Scans queue
 * behind it and start on their own, so nobody needs to do anything; the
 * notice only stops "not scanned" from looking like a fault.
 */
function message(db: TrivyDbStatus, java: TrivyDbStatus & { needed: boolean }): string | null {
  if (db.state === "updating") {
    return db.downloadedAt
      ? "Updating the vulnerability database: a small download, usually under a minute. Scans wait for it, then start on their own."
      : "Downloading the vulnerability database for the first time: about 70 MB, usually 1 to 5 minutes depending on the link. Scans wait for it, then start on their own.";
  }
  if (java.needed && java.state === "updating") {
    return java.downloadedAt
      ? "Updating the Java vulnerability database: usually a minute or two. Scans of images with Java libraries wait for it."
      : "Downloading the Java vulnerability database, needed for images with Java libraries: several hundred MB, so 5 to 15 minutes the first time. Other scans carry on.";
  }
  if (db.state === "missing") {
    return "The vulnerability database isn't downloaded yet: it downloads (about 70 MB) before the first scan.";
  }
  return null;
}

export function ScannerDbNotice() {
  const canRead = useMe().permissions.includes("scans:read");
  const { data } = useQuery({ ...scannerStatusQuery(), enabled: canRead });
  if (!data) return null;
  const text = message(data.db, data.javaDb);
  if (!text) return null;
  const busy = data.db.state === "updating" || (data.javaDb.needed && data.javaDb.state === "updating");
  const since = data.db.state === "updating" ? data.db.lastAttemptAt : data.javaDb.lastAttemptAt;
  return (
    <p role="status" className="flex items-start gap-2 border-b border-border px-4 py-2 text-xs text-foreground">
      {busy && <Spinner className="mt-0.5 size-3 shrink-0" />}
      <span>
        {text}
        {busy && since && (
          <span className="text-muted-foreground">
            {" "}
            Started <RelativeTime iso={since} />.
          </span>
        )}
      </span>
    </p>
  );
}
