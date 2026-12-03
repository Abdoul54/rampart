import { randomUUID } from "node:crypto";
import { and, type Db, eq, schema } from "@bulkhead/db";
import { emailSchema, passwordSchema } from "@bulkhead/shared";
import type { Auth } from "../../lib/auth.ts";
import { writeAudit, writeAuditInTransaction } from "../audit/service.ts";
import { resetTwoFactorTx } from "../users/service.ts";

export class ResetPasswordError extends Error {}

export const RESET_USAGE = "Usage: reset-password <email> [--reset-2fa] [--keep-password]";

/** CLI arguments of reset-password; null when invalid. */
export function parseResetArgs(argv: string[]): { email: string; resetTwoFactor: boolean; keepPassword: boolean } | null {
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const positional = argv.filter((a) => !a.startsWith("--"));
  for (const f of flags) if (f !== "--reset-2fa" && f !== "--keep-password") return null;
  if (positional.length !== 1 || !positional[0]) return null;
  const resetTwoFactor = flags.has("--reset-2fa");
  const keepPassword = flags.has("--keep-password");
  if (keepPassword && !resetTwoFactor) return null;
  return { email: positional[0], resetTwoFactor, keepPassword };
}


export interface ResetPasswordResult {
  userId: string;
  sessionsRevoked: number;
  passwordReset: boolean;
  twoFactorReset: boolean;
}

/**
 * Out-of-band recovery (run from the server, see src/cli/reset-password.ts).
 * Sets a new password and/or removes two-factor authentication, revokes every
 * session of that user and writes audit rows, all in one transaction.
 * `password: null` keeps the current password (2FA reset only).
 */
export async function resetPassword(
  deps: { db: Db; auth: Auth },
  input: { email: string; password: string | null; resetTwoFactor?: boolean; actor: string; osUser?: string },
): Promise<ResetPasswordResult> {
  if (input.password === null && !input.resetTwoFactor) throw new ResetPasswordError("Nothing to reset");
  const parsedEmail = emailSchema.safeParse(input.email);
  if (!parsedEmail.success) throw new ResetPasswordError("Enter a valid email address");
  const email = parsedEmail.data;
  let newPassword: string | null = null;
  if (input.password !== null) {
    const parsedPassword = passwordSchema.safeParse(input.password);
    if (!parsedPassword.success) {
      throw new ResetPasswordError(parsedPassword.error.issues[0]?.message ?? "Invalid password");
    }
    newPassword = parsedPassword.data;
  }

  const { db } = deps;
  const auditBase = {
    targetType: "user",
    envId: null,
    ip: null,
    userId: null, // no signed-in user: the actor is recorded in metadata
  } as const;
  const actorMeta = { actor: input.actor, ...(input.osUser ? { osUser: input.osUser } : {}) };

  const user = db.select().from(schema.users).where(eq(schema.users.email, email)).get();
  if (!user) {
    writeAudit(db, {
      ...auditBase,
      action: input.password === null ? "user.reset_2fa" : "user.reset_password",
      targetRef: null,
      metadata: { ...actorMeta, email, outcome: "failure", reason: "unknown_user" },
    });
    throw new ResetPasswordError(`No user with email ${email}`);
  }

  // Same hasher Better Auth verifies with at sign-in.
  const hash = newPassword === null ? null : await (await deps.auth.$context).password.hash(newPassword);
  const now = new Date();

  return db.transaction(
    (tx) => {
      let twoFactorWasEnabled = false;
      let sessionsRevoked = 0;
      if (input.resetTwoFactor) {
        const reset = resetTwoFactorTx(tx, user.id, now);
        twoFactorWasEnabled = reset.wasEnabled;
        sessionsRevoked += reset.sessionsRevoked;
        writeAuditInTransaction(
          tx,
          {
            ...auditBase,
            action: "user.reset_2fa",
            targetRef: user.id,
            metadata: { ...actorMeta, email, outcome: "success", wasEnabled: twoFactorWasEnabled },
          },
          now,
        );
      }
      if (hash === null) return { userId: user.id, sessionsRevoked, passwordReset: false, twoFactorReset: true };
      const updated = tx
        .update(schema.accounts)
        .set({ password: hash, updatedAt: now })
        .where(and(eq(schema.accounts.userId, user.id), eq(schema.accounts.providerId, "credential")))
        .run();
      if (updated.changes === 0) {
        tx.insert(schema.accounts)
          .values({
            id: randomUUID(),
            accountId: user.id,
            providerId: "credential",
            userId: user.id,
            password: hash,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      const revoked = tx.delete(schema.sessions).where(eq(schema.sessions.userId, user.id)).run();

      writeAuditInTransaction(
        tx,
        {
          ...auditBase,
          action: "user.reset_password",
          targetRef: user.id,
          metadata: { ...actorMeta, email, outcome: "success", sessionsRevoked: revoked.changes + sessionsRevoked },
        },
        now,
      );
      return { userId: user.id, sessionsRevoked: revoked.changes + sessionsRevoked, passwordReset: true, twoFactorReset: Boolean(input.resetTwoFactor) };
    },
    { behavior: "immediate" },
  );
}
