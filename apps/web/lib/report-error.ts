"use client";

import { toast } from "@rampart/ui/components/toast";
import { ApiRequestError } from "./api/errors";
import { connection, wasNotSent } from "./connection";

/** A request that failed on the network may be the first sign of an outage: the socket notices within this. */
const SETTLE_MS = 1500;

/**
 * An action failed: say it in a toast. Not during an outage, which isn't the
 * action's failure: the strip at the top says Rampart is reconnecting, and
 * that this wasn't sent.
 */
export function reportError(title: string, error: unknown, description?: string): void {
  if (wasNotSent(error)) return;
  const say = () => toast.add({ type: "error", title, description: description ?? (error instanceof ApiRequestError ? error.message : undefined) });
  if (!(error instanceof TypeError)) {
    say();
    return;
  }
  setTimeout(() => {
    if (connection.get() === "online") say();
    else connection.unsent();
  }, SETTLE_MS);
}
