import "server-only";
import type { AppType } from "@bulkhead/api/types";
import { hc } from "hono/client";
import { cookies } from "next/headers";

const API_INTERNAL_URL = process.env.API_INTERNAL_URL ?? "http://127.0.0.1:3000";

/**
 * Hono RPC client for Server Components and Route Handlers. Calls the API
 * directly over the internal network and forwards the user's cookies.
 */
export async function serverApi() {
  const cookieHeader = (await cookies()).toString();
  return hc<AppType>(API_INTERNAL_URL, {
    headers: cookieHeader ? { cookie: cookieHeader } : {},
    init: { cache: "no-store" },
  });
}
