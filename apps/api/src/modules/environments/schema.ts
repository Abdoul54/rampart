import type { EnvironmentRow } from "@bulkhead/db";
import { endpointKind, type EnvironmentView, type HealthSnapshot } from "@bulkhead/shared";

export {
  createEnvironmentSchema,
  deleteEnvironmentSchema,
  testConnectionSchema,
  updateEnvironmentSchema,
} from "@bulkhead/shared";

/** Hide what only admins may see: the raw endpoint and raw connection errors. */
export function redactHealth(snapshot: HealthSnapshot | null, canManage: boolean): HealthSnapshot | null {
  if (!snapshot?.error || canManage) return snapshot;
  return { ...snapshot, error: { code: snapshot.error.code } };
}

export function toEnvironmentView(
  row: EnvironmentRow,
  opts: { canManage: boolean; health: HealthSnapshot | null },
): EnvironmentView {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    endpointKind: endpointKind(row.endpoint),
    ...(opts.canManage ? { endpoint: row.endpoint } : {}),
    status: row.status,
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    health: redactHealth(opts.health, opts.canManage),
  };
}
