import { z } from "zod";
import { emailSchema, passwordSchema } from "./auth.ts";
import { can, PERMISSIONS, type Permission, type Role, roleSchema, type RoleAssignment } from "./rbac.ts";

/** Invite and reset links are valid for 72 hours and work once. */
export const USER_LINK_TTL_MS = 72 * 60 * 60 * 1000;
/** Users who must enrol in 2FA get this long after the requirement first applies to them. */
export const TWO_FACTOR_GRACE_MS = 72 * 60 * 60 * 1000;
export const BACKUP_CODE_COUNT = 10;

/** Who must use two-factor authentication. `admins`: anyone with an admin grant, global or scoped. */
export const REQUIRE_2FA = ["off", "admins", "everyone"] as const;
export type Require2fa = (typeof REQUIRE_2FA)[number];

/**
 * Defaults apply to keys missing from app_settings. Changing one changes every
 * install that never set the key: migrate those first (see 0016).
 */
export const SETTINGS = {
  /** Two-factor authentication is recommended, and required only where an admin says so. */
  "security.require_2fa": { default: "off" as Require2fa, schema: z.enum(REQUIRE_2FA) },
  /** Private hosts notification channels may reach (host names, IPs, CIDRs). Changed through /api/notifications/settings. */
  "notifications.private_hosts": { default: [] as string[], schema: z.array(z.string().max(253)).max(50) },
} as const;
export type SettingKey = keyof typeof SETTINGS;
export type Settings = { [K in SettingKey]: z.infer<(typeof SETTINGS)[K]["schema"]> };

/** The name of `security.require_2fa` before 0.8 (a boolean). Accepted in updates only. Remove in 0.9.0. */
export const DEPRECATED_REQUIRE_2FA_ADMINS = "security.require_2fa_admins";

export const updateSettingsSchema = z
  .object({
    "security.require_2fa": z.enum(REQUIRE_2FA).optional(),
    [DEPRECATED_REQUIRE_2FA_ADMINS]: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, "Nothing to update")
  .refine((v) => v["security.require_2fa"] === undefined || v[DEPRECATED_REQUIRE_2FA_ADMINS] === undefined, {
    path: [DEPRECATED_REQUIRE_2FA_ADMINS],
    message: "Send security.require_2fa alone: this is its old name",
  });

export const grantInputSchema = z.object({
  role: roleSchema,
  /** null: every environment. */
  environmentId: z.string().min(1).max(64).nullable(),
});
export type GrantInput = z.infer<typeof grantInputSchema>;

export const inviteUserSchema = z.object({
  name: z.string().trim().min(1, "Enter a name").max(100),
  email: emailSchema,
  grants: z.array(grantInputSchema).max(50),
});
export type InviteUserInput = z.infer<typeof inviteUserSchema>;

export const updateGrantSchema = grantInputSchema;

/** Typed confirmation for destructive user actions: the user's email. */
export const confirmUserSchema = z.object({ confirm: z.string().max(254) });

/** Token from a link's fragment; base64url, 43 characters for 32 bytes. */
export const linkTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/, "This link is not valid");

export const acceptLinkSchema = z.object({
  token: linkTokenSchema,
  password: passwordSchema,
});
export type AcceptLinkInput = z.infer<typeof acceptLinkSchema>;

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Enter your current password").max(256),
  newPassword: passwordSchema,
});
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

export const USER_STATUSES = ["active", "invited", "invite_expired", "disabled"] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export interface Grant {
  id: string;
  role: Role;
  environmentId: string | null;
  /** Null for global grants, or when the environment no longer exists. */
  environmentName: string | null;
  createdAt: string;
  createdBy: { id: string; name: string } | null;
}

export interface TwoFactorState {
  enabled: boolean;
  /** The requirement applies to this user (see twoFactorRequiredFor). */
  required: boolean;
  /** Required, not enrolled: enrol by then. Null when not required or already enrolled. */
  enrolBy: string | null;
  /** Required, not enrolled and the grace period is over: only enrolment is allowed. */
  blocked: boolean;
}

export const NO_TWO_FACTOR: TwoFactorState = { enabled: false, required: false, enrolBy: null, blocked: false };

export interface UserSummary {
  id: string;
  name: string;
  email: string;
  status: UserStatus;
  grants: { role: Role; environmentId: string | null; environmentName: string | null }[];
  twoFactorEnabled: boolean;
  lastActiveAt: string | null;
  createdAt: string;
  disabledAt: string | null;
}

export interface UserLinkInfo {
  kind: "invite" | "password_reset";
  createdAt: string;
  expiresAt: string;
  createdBy: { id: string; name: string } | null;
}

export interface EffectivePermissions {
  environmentId: string;
  environmentName: string;
  permissions: Permission[];
}

export interface UserDetail extends UserSummary {
  grantsDetail: Grant[];
  twoFactor: TwoFactorState;
  /** The outstanding (unused, unexpired, unrevoked) link, if any. */
  pendingLink: UserLinkInfo | null;
  /** Permissions granted without an environment (users, audit, settings…). */
  globalPermissions: Permission[];
  effective: EffectivePermissions[];
  disabledBy: { id: string; name: string } | null;
}

/** Returned once, when an invite or reset link is created. */
export interface CreatedLink {
  kind: "invite" | "password_reset";
  /** Path plus fragment, e.g. /invite#<token>. The token is never shown again. */
  path: string;
  expiresAt: string;
}

export interface SessionView {
  id: string;
  createdAt: string;
  lastActiveAt: string;
  expiresAt: string;
  ipAddress: string | null;
  userAgent: string | null;
  current: boolean;
}

/** What the public link page shows before the password is set. */
export interface LinkPreview {
  kind: "invite" | "password_reset";
  name: string;
  email: string;
  expiresAt: string;
}

/** Permissions that only make sense per environment (checked with an envId). */
export const ENVIRONMENT_PERMISSIONS: readonly Permission[] = [
  "environments:read",
  "containers:read",
  "containers:operate",
  "containers:manage",
  "containers:logs",
  "containers:exec",
  "stacks:read",
  "stacks:operate",
  "stacks:manage",
  "resources:read",
  "images:pull",
  "resources:manage",
  "posture:read",
  "posture:accept",
  "scans:read",
  "scans:run",
  "scans:accept",
  "policies:assign",
  "policies:override",
];

/** Effective per-environment permissions of a set of grants (same check as the API). */
export function effectivePermissions(
  grants: readonly RoleAssignment[],
  environments: readonly { id: string; name: string }[],
): EffectivePermissions[] {
  return environments
    .map((e) => ({
      environmentId: e.id,
      environmentName: e.name,
      permissions: ENVIRONMENT_PERMISSIONS.filter((p) => can(grants, p, e.id)),
    }))
    .filter((e) => e.permissions.length > 0);
}

/** Must someone with these grants use 2FA? An admin grant anywhere (global or scoped) makes an admin. */
export const twoFactorRequiredFor = (policy: Require2fa, grants: readonly RoleAssignment[]) =>
  policy === "everyone" || (policy === "admins" && grants.some((g) => g.role === "admin"));

/** Holds a global admin grant: counts toward last-admin protection. */
export const isGlobalAdmin = (grants: readonly RoleAssignment[]) =>
  grants.some((g) => g.role === "admin" && g.environmentId === null);

/** "Admin", "Operator · prod", "Viewer · 3 environments"… for list rows. */
export function grantsSummary(grants: readonly { role: Role; environmentId: string | null; environmentName: string | null }[]): string {
  if (!grants.length) return "No access";
  const order: Role[] = ["admin", "operator", "viewer"];
  const label: Record<Role, string> = { admin: "Admin", operator: "Operator", viewer: "Viewer" };
  const parts: string[] = [];
  for (const role of order) {
    const mine = grants.filter((g) => g.role === role);
    if (!mine.length) continue;
    if (mine.some((g) => g.environmentId === null)) parts.push(label[role]);
    else if (mine.length === 1) parts.push(`${label[role]} · ${mine[0]?.environmentName ?? "deleted environment"}`);
    else parts.push(`${label[role]} · ${mine.length} environments`);
  }
  return parts.join(", ");
}

// Keep ENVIRONMENT_PERMISSIONS honest: every entry is a real permission.
for (const p of ENVIRONMENT_PERMISSIONS) if (!Object.hasOwn(PERMISSIONS, p)) throw new Error(`Unknown permission ${p}`);
