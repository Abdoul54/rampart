import type { AppType } from "@rampart/api/types";
import { hc } from "hono/client";
import { guardedFetch } from "../connection";

/**
 * Hono RPC client for the browser. Same-origin: in dev Next forwards /api to
 * Hono, in production Hono serves both. While the API is unreachable it
 * refuses requests without sending them (lib/connection.ts).
 */
export const api = hc<AppType>("/", { fetch: guardedFetch });
