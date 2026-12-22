import type { Db } from "@rampart/db";
import type { Auth, AuthEvents } from "../../lib/auth.ts";
import type { SocketRegistry } from "../../lib/ws/registry.ts";
import { UserNotices } from "../account/notices.ts";
import { SettingsService } from "../settings/service.ts";
import { UserAccess } from "./access.ts";
import { UsersService } from "./service.ts";

/** Settings, per-request access checks, user management and one-time notes, wired together. */
export function createUserManagement(deps: { db: Db; auth: Auth; authEvents: AuthEvents; sockets: SocketRegistry; now?: () => Date }) {
  const now = deps.now ? { now: deps.now } : {};
  const settings = new SettingsService({ db: deps.db, ...now });
  const access = new UserAccess({ db: deps.db, settings, ...now });
  const users = new UsersService({ db: deps.db, auth: deps.auth, sockets: deps.sockets, access, ...now });
  const notices = new UserNotices({ db: deps.db, ...now });
  // Open sockets close when the user is disabled or blocked on 2FA enrolment.
  deps.sockets.allowed = (userId) => access.allowed(userId);
  deps.authEvents.twoFactorEnabled = ({ userId }) => notices.twoFactorEnabled(userId);
  settings.onChange = (changed, before) => {
    if (!changed.includes("security.require_2fa")) return;
    access.requirementChanged(before["security.require_2fa"]);
    notices.requirementChanged();
  };
  return { settings, access, users, notices };
}
