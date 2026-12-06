import { createAuthClient } from "better-auth/react";
import { twoFactorClient } from "better-auth/client/plugins";
import { guardedFetch } from "./connection";

/**
 * Better Auth client for sign-in/out, session state and two-factor
 * authentication. Same-origin: in dev Next forwards /api to Hono, in
 * production Hono serves both.
 */
export const authClient = createAuthClient({
  ...(typeof window !== "undefined" ? { baseURL: window.location.origin } : {}),
  basePath: "/api/auth",
  // The session check on focus waits while the API is unreachable (lib/connection.ts).
  fetchOptions: { customFetchImpl: guardedFetch },
  plugins: [twoFactorClient()],
});
