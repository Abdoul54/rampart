"use client";

import type { CreatedLink } from "@rampart/shared";
import { CopyButton } from "@rampart/ui/components/copy-button";
import { Input } from "@rampart/ui/components/input";
import { useEffect, useState } from "react";
import { linkUrl } from "@/lib/users";

/** A one-time link, shown once with a copy button. Nothing is stored in the browser. */
export function CopyLink({ link }: { link: CreatedLink }) {
  const [url, setUrl] = useState("");
  useEffect(() => setUrl(linkUrl(link)), [link]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2">
        <Input readOnly value={url} aria-label="One-time link" className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
        <CopyButton text={url} label="Copy" aria-label="Copy link" variant="secondary" />
      </div>
      <p className="text-xs text-muted-foreground">
        Shown once: Rampart only keeps a hash of it. It works once and expires{" "}
        <time dateTime={link.expiresAt} suppressHydrationWarning>
          {new Date(link.expiresAt).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}
        </time>{" "}
        (72 hours). Send it to the person over a channel you trust.
      </p>
    </div>
  );
}
