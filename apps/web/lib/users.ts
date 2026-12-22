import type {
  CreatedLink,
  GrantInput,
  InviteUserInput,
  LinkPreview,
  Role,
  Require2fa,
  SessionView,
  Settings,
  UserDetail,
  UserNotice,
  UserStatus,
  UserSummary,
} from "@rampart/shared";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api/client";
import { unwrap } from "./api/errors";

export const userKeys = {
  all: ["users"] as const,
  list: () => [...userKeys.all, "list"] as const,
  detail: (id: string) => [...userKeys.all, "detail", id] as const,
  sessions: (id: string) => [...userKeys.all, "sessions", id] as const,
  mySessions: ["me", "sessions"] as const,
  settings: ["settings"] as const,
};

const u = () => api.api.users[":id"];

export const usersQuery = () =>
  queryOptions({
    queryKey: userKeys.list(),
    queryFn: async (): Promise<UserSummary[]> => (await unwrap(await api.api.users.$get())).users as UserSummary[],
    refetchInterval: 60_000,
  });

export const userQuery = (id: string) =>
  queryOptions({
    queryKey: userKeys.detail(id),
    queryFn: async (): Promise<UserDetail> => (await unwrap(await u().$get({ param: { id } }))).user as UserDetail,
  });

export const userSessionsQuery = (id: string) =>
  queryOptions({
    queryKey: userKeys.sessions(id),
    queryFn: async (): Promise<SessionView[]> => (await unwrap(await u().sessions.$get({ param: { id } }))).sessions,
    refetchInterval: 60_000,
  });

export const mySessionsQuery = () =>
  queryOptions({
    queryKey: userKeys.mySessions,
    queryFn: async (): Promise<SessionView[]> => (await unwrap(await api.api.me.sessions.$get())).sessions,
  });

export const settingsQuery = () =>
  queryOptions({
    queryKey: userKeys.settings,
    queryFn: async (): Promise<Settings> => (await unwrap(await api.api.settings.$get())).settings as Settings,
  });

export const userApi = {
  invite: async (json: InviteUserInput): Promise<{ user: UserSummary; link: CreatedLink }> =>
    (await unwrap(await api.api.users.$post({ json }))) as { user: UserSummary; link: CreatedLink },
  createLink: async (id: string): Promise<CreatedLink> => (await unwrap(await u().links.$post({ param: { id } }))).link as CreatedLink,
  disable: async (id: string, confirm: string) => unwrap(await u().disable.$post({ param: { id }, json: { confirm } })),
  enable: async (id: string) => unwrap(await u().enable.$post({ param: { id } })),
  addGrant: async (id: string, json: GrantInput) => unwrap(await u().grants.$post({ param: { id }, json })),
  updateGrant: async (id: string, grantId: string, json: GrantInput) =>
    unwrap(await u().grants[":grantId"].$patch({ param: { id, grantId }, json })),
  removeGrant: async (id: string, grantId: string) => unwrap(await u().grants[":grantId"].$delete({ param: { id, grantId } })),
  revokeSession: async (id: string, sessionId: string) =>
    unwrap(await u().sessions[":sessionId"].$delete({ param: { id, sessionId } })),
  revokeSessions: async (id: string) => unwrap(await u().sessions.$delete({ param: { id } })),
  resetTwoFactor: async (id: string, confirm: string) => unwrap(await u()["two-factor"].reset.$post({ param: { id }, json: { confirm } })),
  updateSettings: async (json: Partial<Settings>): Promise<Settings> =>
    (await unwrap(await api.api.settings.$patch({ json }))).settings as Settings,
};

export const accountApi = {
  changePassword: async (currentPassword: string, newPassword: string) =>
    unwrap(await api.api.me.password.$post({ json: { currentPassword, newPassword } })),
  revokeSession: async (sessionId: string) => unwrap(await api.api.me.sessions[":sessionId"].$delete({ param: { sessionId } })),
  revokeOtherSessions: async () => unwrap(await api.api.me.sessions.$delete()),
  dismissNotice: async (notice: UserNotice) => unwrap(await api.api.me.notices[":notice"].dismiss.$post({ param: { notice } })),
};

export const linkApi = {
  preview: async (token: string): Promise<LinkPreview> => (await unwrap(await api.api.links.preview.$post({ json: { token } }))).link as LinkPreview,
  accept: async (token: string, password: string) => unwrap(await api.api.links.accept.$post({ json: { token, password } })),
};

export const REQUIRE_2FA_LABEL: Record<Require2fa, string> = { off: "Off", admins: "Admins only", everyone: "Everyone" };

export const ROLE_LABEL: Record<Role, string> = { admin: "Admin", operator: "Operator", viewer: "Viewer" };

export const STATUS_LABEL: Record<UserStatus, string> = {
  active: "Active",
  invited: "Invited",
  invite_expired: "Invite expired",
  disabled: "Disabled",
};

/** The full link to hand to the user (origin + path + #token). */
export function linkUrl(link: CreatedLink): string {
  return `${window.location.origin}${link.path}`;
}

/** "Firefox on Linux"-style label; the raw string goes in a tooltip. */
export function userAgentLabel(ua: string | null): string {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : /curl\//i.test(ua)
            ? "curl"
            : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Linux/.test(ua) ? "Linux" : null;
  return os ? `${browser} on ${os}` : browser;
}
