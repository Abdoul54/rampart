import { z } from "zod";

export const ROLES = ["admin", "operator", "viewer"] as const;
export type Role = (typeof ROLES)[number];
export const roleSchema = z.enum(ROLES);

export const ROLE_DEFINITIONS: Record<Role, { name: string; description: string }> = {
  admin: {
    name: "Admin",
    description: "Full access, including users, roles and settings.",
  },
  operator: {
    name: "Operator",
    description: "Operate workloads: deploy, start, stop and inspect.",
  },
  viewer: {
    name: "Viewer",
    description: "Read-only access.",
  },
};

/**
 * Permission -> roles allowed. Deny by default: anything not listed here is
 * refused, and a role only gets what a line below grants it.
 * Each module adds its own permissions as it lands.
 */
export const PERMISSIONS = {
  "users:read": ["admin"],
  "users:manage": ["admin"],
  "audit:read": ["admin"],
  "environments:read": ["admin", "operator", "viewer"],
  // Global grants only (routes check it without an environment scope): a
  // scoped admin could otherwise repoint "their" environment at another host.
  "environments:manage": ["admin"],
  // Checked per environment: environment-scoped grants count.
  "containers:read": ["admin", "operator", "viewer"],
  "containers:operate": ["admin", "operator"],
  "containers:manage": ["admin"],
  // Logs often contain secrets, so not viewers.
  "containers:logs": ["admin", "operator"],
  // A shell in a container: admin only.
  "containers:exec": ["admin"],
  // Checked per environment. Reading the compose file needs stacks:operate
  // (it often holds secrets); viewers see services and status.
  "stacks:read": ["admin", "operator", "viewer"],
  // Redeploy an unchanged file, pull, stop, start.
  "stacks:operate": ["admin", "operator"],
  // Create, edit, deploy a changed file, down, delete: an arbitrary compose
  // file can mount / or run privileged, which is root on the host.
  "stacks:manage": ["admin"],
  // Images, volumes and networks (checked per environment).
  "resources:read": ["admin", "operator", "viewer"],
  // Pulling doesn't run anything; operators already pull in stacks.
  "images:pull": ["admin", "operator"],
  // Remove and prune: data loss, admin only.
  "resources:manage": ["admin"],
  // Findings and scores (checked per environment). Re-evaluating is harmless.
  "posture:read": ["admin", "operator", "viewer"],
  // Accept a risk or revoke an acceptance.
  "posture:accept": ["admin"],
  // Image scans (checked per environment). Results are read by everyone.
  "scans:read": ["admin", "operator", "viewer"],
  // Queue a scan: it only reads the image, but costs CPU and disk.
  "scans:run": ["admin", "operator"],
  // Accept a CVE for an image repository, or revoke an acceptance.
  "scans:accept": ["admin"],
  // Policies: everyone sees what gates their deploys.
  "policies:read": ["admin", "operator", "viewer"],
  // Create, edit, import, delete a custom policy. Global grants only (routes
  // check it without an environment): a policy can apply to every environment.
  "policies:manage": ["admin"],
  // Choose an environment's or a stack's policy (checked per environment).
  "policies:assign": ["admin"],
  // Break-glass: deploy past a blocking policy with a reason (per environment).
  "policies:override": ["admin"],
  // Notification channels, their secrets and the outbound allowlist. Global
  // grants only (routes check it without an environment): a channel can
  // receive events from every environment.
  "notifications:manage": ["admin"],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

/**
 * A role granted to a user. `environmentId: null` is a global grant; otherwise
 * the role only applies to that environment.
 */
export interface RoleAssignment {
  role: Role;
  environmentId: string | null;
}

export const roleAssignmentSchema = z.object({
  role: roleSchema,
  environmentId: z.string().nullable(),
});

/**
 * Pure permission check, shared by the API (enforcement) and the web (hiding UI).
 * - Unknown permissions are denied.
 * - Global grants apply everywhere.
 * - Environment-scoped grants apply only when the request targets that environment.
 */
export function can(
  assignments: readonly RoleAssignment[],
  permission: Permission,
  environmentId: string | null = null,
): boolean {
  if (!Object.hasOwn(PERMISSIONS, permission)) return false;
  const allowed: readonly Role[] = PERMISSIONS[permission];
  return assignments.some(
    (a) =>
      allowed.includes(a.role) &&
      (a.environmentId === null || (environmentId !== null && a.environmentId === environmentId)),
  );
}

/** Permissions granted globally (not environment-scoped). */
export function globalPermissions(assignments: readonly RoleAssignment[]): Permission[] {
  return (Object.keys(PERMISSIONS) as Permission[]).filter((p) => can(assignments, p));
}
