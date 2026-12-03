import { createAuthClient } from "better-auth/react";
import { twoFactorClient } from "better-auth/client/plugins";

/**
 * Better Auth client for sign-in/out, session state and two-factor
 * authentication. Same-origin: in dev Next forwards /api to Hono, in
 * production Hono serves both.
 */
export const authClient = createAuthClient({
  ...(typeof window !== "undefined" ? { baseURL: window.location.origin } : {}),
  basePath: "/api/auth",
  plugins: [twoFactorClient()],
});
