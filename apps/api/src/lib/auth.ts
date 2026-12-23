import { type Db, eq, schema } from "@rampart/db";
import { BACKUP_CODE_COUNT, describeError, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@rampart/shared";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import { twoFactor } from "better-auth/plugins/two-factor";
import type { Context } from "hono";
import { tryGetContext } from "hono/context-storage";
import { annotateCurrentRequest } from "../modules/audit/service.ts";
import { backupCodeHasher } from "./backup-codes.ts";
import { CLIENT_IP_HEADER } from "./client-ip.ts";
import { requestOrigin } from "./origin.ts";
import type { AppEnv } from "./context.ts";
import { logServerError } from "./server-errors.ts";

/** Same error as a wrong password: a disabled account must not be distinguishable. */
const invalidCredentials = () =>
  new APIError("UNAUTHORIZED", { message: "Invalid email or password", code: "INVALID_EMAIL_OR_PASSWORD" });

const TWO_FACTOR_VERIFY_PATHS = new Set(["/two-factor/verify-totp", "/two-factor/verify-backup-code"]);

const HOUR = 60 * 60;

export interface AuthOptions {
  db: Db;
  secret: string;
  baseUrl: string;
  trustedOrigins: string[];
  /**
   * Also trust each request's own origin (BETTER_AUTH_URL unset): Rampart then
   * works on whatever address it's reached on. See lib/origin.ts.
   */
  sameOrigin?: boolean;
  /** Read X-Forwarded-Proto/Host for the request's own origin (TRUST_PROXY). */
  trustProxy?: boolean;
  /** __Secure- cookies with the Secure flag (production over HTTPS). */
  secureCookies?: boolean;
  /** Tests can turn this off; always on otherwise. */
  rateLimit?: boolean;
  /** Told about failed sign-ins (notifications watch for repeats). */
  events?: AuthEvents;
}

/**
 * What the sign-in flow reports, for security notifications and one-time
 * notes. The object is created before their services exist and filled in later.
 */
export interface AuthEvents {
  /** A failed email sign-in: wrong password, unknown or disabled account. */
  signInFailed: (info: { email: string | null; ip: string | null }) => void;
  /** A wrong two-factor code (five in a row lock the account's 2FA for 15 minutes). */
  twoFactorFailed: () => void;
  /** A user confirmed their enrolment: two-factor is on. */
  twoFactorEnabled: (info: { userId: string }) => void;
  /** A request Better Auth's rate limiter refused. */
  rateLimited: (info: { path: string; ip: string | null }) => void;
}

export function createAuthEvents(): AuthEvents {
  return { signInFailed: () => {}, twoFactorFailed: () => {}, twoFactorEnabled: () => {}, rateLimited: () => {} };
}

export function createAuth(opts: AuthOptions) {
  const { hashBackupCode, backupCodeStore } = backupCodeHasher(opts.secret);
  return betterAuth({
    appName: "Rampart",
    baseURL: opts.baseUrl,
    basePath: "/api/auth",
    secret: opts.secret,
    trustedOrigins: opts.sameOrigin
      ? (request?: Request) => {
          const own = request ? requestOrigin(request, opts.trustProxy ?? false) : null;
          return own ? [...opts.trustedOrigins, own] : opts.trustedOrigins;
        }
      : opts.trustedOrigins,
    telemetry: { enabled: false },
    // Its own logger prints the whole error. The request is the one being
    // handled; a call from our code (auth.api) throws, and ends in onError.
    onAPIError: {
      onError: (error) => {
        if (isAPIError(error) && error.statusCode < 500) return;
        const c = tryGetContext<AppEnv>();
        if (c) logServerError(c, error);
        else console.error(`[auth] ${describeError(error)}`);
      },
    },

    database: drizzleAdapter(opts.db, {
      provider: "sqlite",
      usePlural: true,
      schema: {
        users: schema.users,
        sessions: schema.sessions,
        accounts: schema.accounts,
        verifications: schema.verifications,
        twoFactors: schema.twoFactors,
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
      // Profile and session management go through Rampart's audited routes
      // (/api/me/*, /api/users/*), which also close the affected sockets.
      "/update-user",
      "/change-password",
      "/set-password",
      "/list-sessions",
      "/revoke-session",
      "/revoke-sessions",
      "/revoke-other-sessions",
      "/list-accounts",
      "/unlink-account",
      // TOTP only: no email/SMS delivery; the URI is shown once, at enrolment.
      "/two-factor/send-otp",
      "/two-factor/verify-otp",
      "/two-factor/get-totp-uri",
    ],

    plugins: [
      twoFactor({
        issuer: "Rampart",
        totpOptions: { digits: 6, period: 30 },
        backupCodeOptions: { amount: BACKUP_CODE_COUNT, length: 10, storeBackupCodes: backupCodeStore },
        // Consecutive failed codes at sign-in lock 2FA for the account.
        accountLockout: { enabled: true, maxFailedAttempts: 5, durationSeconds: 15 * 60 },
        twoFactorCookieMaxAge: 10 * 60,
      }),
    ],

    databaseHooks: {
      session: {
        create: {
          // Every way into a session (password, then 2FA) ends here, after the
          // password was checked: a disabled account gets the wrong-password error.
          before: async (session) => {
            const user = opts.db
              .select({ disabledAt: schema.users.disabledAt })
              .from(schema.users)
              .where(eq(schema.users.id, session.userId))
              .get();
            if (user?.disabledAt) {
              // Not subject to the per-IP failure cap: this needs the disabled user's
              // real password (and sign-in is rate limited), and it must not hide
              // behind an earlier wrong-password row from the same IP.
              annotateCurrentRequest({ targetType: "user", targetRef: session.userId, metadata: { reason: "account_disabled" }, bypassFailureCap: true });
              throw invalidCredentials();
            }
          },
        },
      },
    },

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
        // 2FA codes: on top of the plugin's per-account lockout.
        "/two-factor/verify-*": { window: 60, max: 6 },
        "/two-factor/enable": { window: 60, max: 5 },
        "/two-factor/disable": { window: 60, max: 5 },
        "/two-factor/generate-backup-codes": { window: 60, max: 5 },
      },
    },

    advanced: {
      cookiePrefix: "rampart",
      // Always check the Origin of cookie-carrying requests, tests included (Better Auth skips it under NODE_ENV=test).
      disableOriginCheck: false,
      disableCSRFCheck: false,
      // Explicit: the base URL is a placeholder when Rampart works out its origin per request.
      ...(opts.secureCookies !== undefined ? { useSecureCookies: opts.secureCookies } : {}),
      database: { generateId: "uuid" },
      ipAddress: {
        // Set by the API from the socket (or the single trusted proxy); any
        // client-sent copy is stripped first. See lib/client-ip.ts.
        ipAddressHeaders: [CLIENT_IP_HEADER],
      },
    },

    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const body = (ctx.body ?? {}) as Record<string, unknown>;
        if (ctx.path === "/two-factor/enable") {
          // TOTP only, under Rampart's issuer name.
          if (body.method === "otp" || body.issuer !== undefined) throw new APIError("BAD_REQUEST", { message: "Only authenticator apps are supported" });
        }
        if (ctx.path === "/two-factor/disable") {
          const c = tryGetContext<AppEnv>();
          if (c?.get("twoFactor")?.required) {
            // Thrown before the endpoint runs, so the after-hook won't name it.
            annotateCurrentRequest({ action: "account.2fa_disable", metadata: { reason: "TWO_FACTOR_REQUIRED" } });
            throw new APIError("FORBIDDEN", { message: "Two-factor authentication is required for your account", code: "TWO_FACTOR_REQUIRED" });
          }
        }
        if (TWO_FACTOR_VERIFY_PATHS.has(ctx.path)) {
          // No "trust this device": every sign-in asks for a code.
          const next: Record<string, unknown> = { ...body, trustDevice: false };
          // Stored backup codes are hashes: compare hashes (see backup-codes.ts).
          if (ctx.path === "/two-factor/verify-backup-code" && typeof body.code === "string") next.code = hashBackupCode(body.code);
          return { context: { body: next } };
        }
      }),
      // Runs after success *and* failure (returned is then an APIError). Only
      // labels the request; the audit middleware writes the row.
      after: createAuthMiddleware(async (ctx) => {
        const failed = isAPIError(ctx.context.returned);

        const c = tryGetContext<AppEnv>();
        // A reason set earlier in this request (e.g. account_disabled) wins.
        const earlierReason = c?.get("audit")?.metadata?.reason;
        const code = failed && isAPIError(ctx.context.returned) ? ctx.context.returned.body?.code : undefined;
        const reason = earlierReason ?? code;
        const returned = ctx.context.returned as Record<string, unknown> | undefined;

        if (ctx.path === "/sign-in/email") {
          const body = ctx.body as { email?: unknown } | undefined;
          const email =
            typeof body?.email === "string" ? body.email.trim().toLowerCase().slice(0, 254) : null;
          const userId = failed ? null : (ctx.context.newSession?.user.id ?? null);
          // The 2FA plugin swaps the session for a pending-2FA cookie after this hook.
          const pending =
            !failed &&
            (Boolean((ctx.context.newSession?.user as { twoFactorEnabled?: boolean } | undefined)?.twoFactorEnabled) ||
              Boolean(returned && typeof returned === "object" && "twoFactorRedirect" in returned));
          if (failed) opts.events?.signInFailed({ email, ip: c?.get("clientIp") ?? null });
          annotateCurrentRequest({
            action: "auth.login",
            userId,
            ...(userId ? { targetType: "user", targetRef: userId } : {}),
            metadata: { email, ...(reason ? { reason } : {}), ...(pending ? { twoFactor: "pending" } : {}) },
          });
        } else if (ctx.path === "/sign-out") {
          annotateCurrentRequest({ action: "auth.logout" });
        } else if (TWO_FACTOR_VERIFY_PATHS.has(ctx.path)) {
          const method = ctx.path.endsWith("backup-code") ? "backup_code" : "totp";
          if (failed) opts.events?.twoFactorFailed();
          const signedIn = c?.get("user");
          if (signedIn && method === "totp" && !c?.get("twoFactor")?.enabled) {
            // Confirming a new enrolment with a first code.
            if (!failed) opts.events?.twoFactorEnabled({ userId: signedIn.id });
            annotateCurrentRequest({ action: "account.2fa_enrol", targetType: "user", targetRef: signedIn.id, metadata: reason ? { reason } : {} });
          } else {
            const userId = signedIn?.id ?? (failed ? null : (ctx.context.newSession?.user.id ?? null));
            annotateCurrentRequest({
              action: "auth.2fa_verify",
              userId,
              ...(userId ? { targetType: "user", targetRef: userId } : {}),
              // ("method" is taken by the HTTP method in audit metadata.)
              metadata: { factor: method, ...(reason ? { reason } : {}) },
            });
          }
        } else if (ctx.path === "/two-factor/enable") {
          annotateCurrentRequest({ action: "account.2fa_setup", metadata: reason ? { reason } : {} });
        } else if (ctx.path === "/two-factor/disable") {
          annotateCurrentRequest({ action: "account.2fa_disable", metadata: reason ? { reason } : {} });
        } else if (ctx.path === "/two-factor/generate-backup-codes") {
          annotateCurrentRequest({ action: "account.2fa_backup_codes", metadata: reason ? { reason } : {} });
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
export function authHandler(auth: Auth, events?: AuthEvents) {
  return async (c: Context<AppEnv>) => {
    const headers = new Headers(c.req.raw.headers);
    headers.delete(CLIENT_IP_HEADER);
    const ip = c.get("clientIp");
    if (ip) headers.set(CLIENT_IP_HEADER, ip);
    const res = await auth.handler(new Request(c.req.raw, { headers }));
    // The rate limiter answers before any hook runs.
    if (res.status === 429) events?.rateLimited({ path: new URL(c.req.url).pathname, ip: ip ?? null });
    return res;
  };
}
