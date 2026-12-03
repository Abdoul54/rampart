"use client";

import type { CreatedLink } from "@bulkhead/shared";
import { Button } from "@bulkhead/ui/components/button";
import { Input } from "@bulkhead/ui/components/input";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { linkUrl } from "@/lib/users";

/** A one-time link, shown once with a copy button. Nothing is stored in the browser. */
export function CopyLink({ link }: { link: CreatedLink }) {
  const [url, setUrl] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => setUrl(linkUrl(link)), [link]);

  async function copy() {
    await navigator.clipboard.writeText(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 2_000);
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2">
        <Input readOnly value={url} aria-label="One-time link" className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
        <Button type="button" variant="secondary" onClick={() => void copy()} aria-label="Copy link">
          {copied ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Shown once: Bulkhead only keeps a hash of it. It works once and expires{" "}
        <time dateTime={link.expiresAt} suppressHydrationWarning>
          {new Date(link.expiresAt).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}
        </time>{" "}
        (72 hours). Send it to the person over a channel you trust.
      </p>
    </div>
  );
}
