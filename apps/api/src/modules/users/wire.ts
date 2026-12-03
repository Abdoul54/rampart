import type { Db } from "@bulkhead/db";
import type { Auth } from "../../lib/auth.ts";
import type { SocketRegistry } from "../../lib/ws/registry.ts";
import { SettingsService } from "../settings/service.ts";
import { UserAccess } from "./access.ts";
import { UsersService } from "./service.ts";

/** Settings, per-request access checks and user management, wired together. */
export function createUserManagement(deps: { db: Db; auth: Auth; sockets: SocketRegistry; now?: () => Date }) {
  const now = deps.now ? { now: deps.now } : {};
  const settings = new SettingsService({ db: deps.db, ...now });
  const access = new UserAccess({ db: deps.db, settings, ...now });
  const users = new UsersService({ db: deps.db, auth: deps.auth, sockets: deps.sockets, access, ...now });
  // Open sockets close when the user is disabled or blocked on 2FA enrolment.
  deps.sockets.allowed = (userId) => access.allowed(userId);
  settings.onChange = (changed) => {
    if (changed.includes("security.require_2fa_admins")) access.restartGracePeriods();
  };
  return { settings, access, users };
}
