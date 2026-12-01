import { createAuthClient } from "better-auth/react";

/**
 * Better Auth client for sign-in/out and session state. Same-origin: in dev
 * Next forwards /api to Hono, in production Hono serves both.
 */
export const authClient = createAuthClient({
  ...(typeof window !== "undefined" ? { baseURL: window.location.origin } : {}),
  basePath: "/api/auth",
});
