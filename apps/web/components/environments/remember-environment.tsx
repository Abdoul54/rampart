"use client";

import { useEffect } from "react";
import { ENV_COOKIE } from "@/lib/environments";

/** Remembers the open environment so "/" can return to it. Not sensitive: access is re-checked on use. */
export function RememberEnvironment({ envId }: { envId: string }) {
  useEffect(() => {
    document.cookie = `${ENV_COOKIE}=${encodeURIComponent(envId)}; Path=/; Max-Age=31536000; SameSite=Lax`;
  }, [envId]);
  return null;
}
