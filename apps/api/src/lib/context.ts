import type { RoleAssignment } from "@bulkhead/shared";
import type { HttpBindings } from "@hono/node-server";

export interface SessionUser {
  id: string;
  name: string;
  email: string;
}

export interface SessionInfo {
  id: string;
  expiresAt: Date;
}

/** What a handler wants recorded about this request; merged into the audit row. */
export interface AuditAnnotation {
  action?: string;
  /** Overrides the session user (e.g. the user who just signed in). */
  userId?: string | null;
  targetType?: string;
  targetRef?: string;
  envId?: string;
  /** Must never contain secrets or request bodies. */
  metadata?: Record<string, unknown>;
  /** Record this request even though its method doesn't mutate (e.g. exports). */
  record?: boolean;
}

export interface AppVariables {
  /** Trusted client IP (see lib/client-ip.ts). Null when unknown. */
  clientIp: string | null;
  user: SessionUser | null;
  session: SessionInfo | null;
  roles: RoleAssignment[];
  audit: AuditAnnotation | undefined;
}

export interface AppEnv {
  Bindings: HttpBindings;
  Variables: AppVariables;
}
