import { type Db, schema } from "@bulkhead/db";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@bulkhead/shared";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthMiddleware, isAPIError } from "better-auth/api";
import type { Context } from "hono";
import { annotateCurrentRequest } from "../modules/audit/service.ts";
import { CLIENT_IP_HEADER } from "./client-ip.ts";
import type { AppEnv } from "./context.ts";

const HOUR = 60 * 60;

export interface AuthOptions {
  db: Db;
  secret: string;
  baseUrl: string;
  trustedOrigins: string[];
  /** Tests can turn this off; always on otherwise. */
  rateLimit?: boolean;
}

export function createAuth(opts: AuthOptions) {
  return betterAuth({
    appName: "Bulkhead",
    baseURL: opts.baseUrl,
    basePath: "/api/auth",
    secret: opts.secret,
    trustedOrigins: opts.trustedOrigins,
    telemetry: { enabled: false },

    database: drizzleAdapter(opts.db, {
      provider: "sqlite",
      usePlural: true,
      schema: {
        users: schema.users,
        sessions: schema.sessions,
        accounts: schema.accounts,
        verifications: schema.verifications,
      },
    }),

    emailAndPassword: {
      enabled: true,
      // Accounts come from first-run setup (and, later, admins). Never self sign-up.
      disableSignUp: true,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
      revokeSessionsOnPasswordReset: true,
    },

    // Not used in Phase 1 (no email delivery, no self-service): remove the surface.
    disabledPaths: [
      "/sign-up/email",
      "/request-password-reset",
      "/reset-password",
      "/reset-password/:token",
      "/send-verification-email",
      "/verify-email",
      "/change-email",
      "/delete-user",
    ],

    session: {
      // An infrastructure admin tool: short sliding sessions.
      expiresIn: 8 * HOUR,
      updateAge: 1 * HOUR,
      freshAge: 1 * HOUR,
      // No cookie cache: revocation and role changes take effect immediately.
      cookieCache: { enabled: false },
    },

    rateLimit: {
      enabled: opts.rateLimit ?? true,
      storage: "memory", // single process
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
      },
    },

    advanced: {
      cookiePrefix: "bulkhead",
      database: { generateId: "uuid" },
      ipAddress: {
        // Set by the API from the socket (or the single trusted proxy); any
        // client-sent copy is stripped first. See lib/client-ip.ts.
        ipAddressHeaders: [CLIENT_IP_HEADER],
      },
    },

    hooks: {
      // Runs after success *and* failure (returned is then an APIError). Only
      // labels the request; the audit middleware writes the row.
      after: createAuthMiddleware(async (ctx) => {
        const failed = isAPIError(ctx.context.returned);

        if (ctx.path === "/sign-in/email") {
          const body = ctx.body as { email?: unknown } | undefined;
          const email =
            typeof body?.email === "string" ? body.email.trim().toLowerCase().slice(0, 254) : null;
          const userId = failed ? null : (ctx.context.newSession?.user.id ?? null);
          const reason =
            failed && isAPIError(ctx.context.returned) ? ctx.context.returned.body?.code : undefined;
          annotateCurrentRequest({
            action: "auth.login",
            userId,
            ...(userId ? { targetType: "user", targetRef: userId } : {}),
            metadata: { email, ...(reason ? { reason } : {}) },
          });
        } else if (ctx.path === "/sign-out") {
          annotateCurrentRequest({ action: "auth.logout" });
        }
      }),
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * Hono handler for /api/auth/*. Replaces any client-sent client-IP header with
 * the one we resolved, so Better Auth's rate limiter can't be dodged by spoofing.
 */
export function authHandler(auth: Auth) {
  return (c: Context<AppEnv>) => {
    const headers = new Headers(c.req.raw.headers);
    headers.delete(CLIENT_IP_HEADER);
    const ip = c.get("clientIp");
    if (ip) headers.set(CLIENT_IP_HEADER, ip);
    return auth.handler(new Request(c.req.raw, { headers }));
  };
}
