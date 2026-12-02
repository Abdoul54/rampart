import { randomUUID } from "node:crypto";
import { and, type Db, eq, schema } from "@bulkhead/db";
import { emailSchema, passwordSchema } from "@bulkhead/shared";
import type { Auth } from "../../lib/auth.ts";
import { writeAudit, writeAuditInTransaction } from "../audit/service.ts";

export class ResetPasswordError extends Error {}

export interface ResetPasswordResult {
  userId: string;
  sessionsRevoked: number;
}

/**
 * Out-of-band password reset (run from the server, see src/cli/reset-password.ts).
 * Sets a new password, revokes every session of that user and writes an audit
 * row, all in one transaction.
 */
export async function resetPassword(
  deps: { db: Db; auth: Auth },
  input: { email: string; password: string; actor: string; osUser?: string },
): Promise<ResetPasswordResult> {
  const parsedEmail = emailSchema.safeParse(input.email);
  if (!parsedEmail.success) throw new ResetPasswordError("Enter a valid email address");
  const email = parsedEmail.data;
  const parsedPassword = passwordSchema.safeParse(input.password);
  if (!parsedPassword.success) {
    throw new ResetPasswordError(parsedPassword.error.issues[0]?.message ?? "Invalid password");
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
      action: "user.reset_password",
      targetRef: null,
      metadata: { ...actorMeta, email, outcome: "failure", reason: "unknown_user" },
    });
    throw new ResetPasswordError(`No user with email ${email}`);
  }

  // Same hasher Better Auth verifies with at sign-in.
  const hash = await (await deps.auth.$context).password.hash(parsedPassword.data);
  const now = new Date();

  return db.transaction(
    (tx) => {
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
          metadata: { ...actorMeta, email, outcome: "success", sessionsRevoked: revoked.changes },
        },
        now,
      );
      return { userId: user.id, sessionsRevoked: revoked.changes };
    },
    { behavior: "immediate" },
  );
}
