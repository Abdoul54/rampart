import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { count, type Db, schema } from "@bulkhead/db";
import type { PublicUser, SetupInput } from "@bulkhead/shared";
import type { Auth } from "../../lib/auth.ts";
import { errors } from "../../lib/errors.ts";

const sha256 = (value: string) => createHash("sha256").update(value).digest();

/**
 * First-run setup. While no user exists, a one-time token is generated at
 * startup and printed to the API logs; POST /api/setup must present it. This
 * stops whoever reaches a fresh instance first from claiming it. Once the
 * first admin exists, setup is permanently closed.
 */
export class SetupService {
  readonly #db: Db;
  readonly #auth: Auth;
  #token: string | null = null;

  constructor(deps: { db: Db; auth: Auth }) {
    this.#db = deps.db;
    this.#auth = deps.auth;
  }

  needsSetup(): boolean {
    const row = this.#db.select({ n: count() }).from(schema.users).get();
    return (row?.n ?? 0) === 0;
  }

  /** Call once at startup. Returns the one-time token if setup is pending, else null. */
  start(): string | null {
    this.#token = this.needsSetup() ? randomBytes(24).toString("base64url") : null;
    return this.#token;
  }

  verifyToken(candidate: string): boolean {
    if (!this.#token) return false;
    // Hash both sides so the comparison is constant-time and length-independent.
    return timingSafeEqual(sha256(candidate), sha256(this.#token));
  }

  async createFirstAdmin(input: SetupInput): Promise<PublicUser> {
    const ctx = await this.#auth.$context;
    // Same hasher Better Auth uses on sign-in (scrypt).
    const passwordHash = await ctx.password.hash(input.password);
    const now = new Date();
    const user: PublicUser = { id: randomUUID(), name: input.name, email: input.email };

    // One IMMEDIATE transaction: takes the write lock before re-checking that
    // no user exists, so concurrent setups cannot both succeed.
    const created = this.#db.transaction(
      (tx) => {
        const row = tx.select({ n: count() }).from(schema.users).get();
        if ((row?.n ?? 0) > 0) return false;

        tx.insert(schema.users)
          .values({ ...user, emailVerified: true, createdAt: now, updatedAt: now })
          .run();
        tx.insert(schema.accounts)
          .values({
            id: randomUUID(),
            accountId: user.id,
            providerId: "credential",
            userId: user.id,
            password: passwordHash,
            createdAt: now,
            updatedAt: now,
          })
          .run();
        tx.insert(schema.userRoles)
          .values({
            id: randomUUID(),
            userId: user.id,
            roleId: "admin",
            environmentId: null,
            createdAt: now,
            createdBy: null,
          })
          .run();
        return true;
      },
      { behavior: "immediate" },
    );

    if (!created) throw errors.conflict("Setup has already been completed");
    this.#token = null;
    return user;
  }
}
