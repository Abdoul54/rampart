import { ROLE_DEFINITIONS, ROLES } from "@bulkhead/shared";
import type { Db } from "./client.ts";
import { roles } from "./schema/rbac.ts";

/** Idempotent: inserts missing built-in roles, leaves existing rows untouched. */
export function seedRoles(db: Db, now: Date = new Date()): void {
  db.insert(roles)
    .values(ROLES.map((id) => ({ id, ...ROLE_DEFINITIONS[id], createdAt: now })))
    .onConflictDoNothing({ target: roles.id })
    .run();
}
