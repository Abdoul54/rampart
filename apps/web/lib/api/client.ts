import type { AppType } from "@bulkhead/api/types";
import { hc } from "hono/client";

/**
 * Hono RPC client for the browser. Same-origin: in dev Next forwards /api to
 * Hono, in production Hono serves both.
 */
export const api = hc<AppType>("/");
