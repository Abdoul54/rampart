"use client";

import { useSyncExternalStore } from "react";
import { type ConnectionStatus, connection } from "./connection";

export function useConnection(): ConnectionStatus {
  return useSyncExternalStore(connection.subscribe, connection.get, () => "online");
}

/** Something the user did during this outage wasn't sent. */
export function useUnsent(): boolean {
  return useSyncExternalStore(connection.subscribe, connection.hasUnsent, () => false);
}
