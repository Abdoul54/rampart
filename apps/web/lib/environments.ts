import type { ConnectionErrorCode, EnvironmentStatus, EnvironmentView, HealthSnapshot } from "@rampart/shared";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api/client";
import { unwrap } from "./api/errors";

/** Remembers the last environment a user opened; validated against access on use. */
export const ENV_COOKIE = "rampart_env";

export const environmentKeys = {
  all: ["environments"] as const,
  list: () => [...environmentKeys.all, "list"] as const,
  detail: (id: string) => [...environmentKeys.all, "detail", id] as const,
};

export const environmentsQuery = () =>
  queryOptions({
    queryKey: environmentKeys.list(),
    queryFn: async (): Promise<EnvironmentView[]> =>
      (await unwrap(await api.api.environments.$get())).environments,
    refetchInterval: 30_000,
  });

export const environmentQuery = (id: string) =>
  queryOptions({
    queryKey: environmentKeys.detail(id),
    queryFn: async (): Promise<EnvironmentView> =>
      (await unwrap(await api.api.environments[":envId"].$get({ param: { envId: id } }))).environment,
    // Poll quickly until the first health check lands, then every 30 s.
    refetchInterval: (query) => (query.state.data?.health ? 30_000 : 3_000),
  });

export const environmentApi = {
  check: async (id: string) =>
    unwrap(await api.api.environments[":envId"].check.$post({ param: { envId: id } })),
  create: async (json: { name: string; endpoint: string }) =>
    (await unwrap(await api.api.environments.$post({ json }))).environment,
  update: async (id: string, json: { name?: string; endpoint?: string }) =>
    (await unwrap(await api.api.environments[":envId"].$patch({ param: { envId: id }, json }))).environment,
  remove: async (id: string, confirmName: string) =>
    unwrap(await api.api.environments[":envId"].$delete({ param: { envId: id }, json: { confirmName } })),
  testConnection: async (endpoint: string): Promise<HealthSnapshot> =>
    (await unwrap(await api.api.environments["test-connection"].$post({ json: { endpoint } }))).result,
  suggestedEndpoint: async () =>
    (await unwrap(await api.api.environments["suggested-endpoint"].$get())).endpoint,
};

export const STATUS_LABEL: Record<EnvironmentStatus, string> = {
  online: "Online",
  offline: "Offline",
  unknown: "Not checked yet",
};

export const CONNECTION_ERROR_LABEL: Record<ConnectionErrorCode, string> = {
  unreachable: "Can't reach the Docker endpoint",
  timeout: "Docker didn't answer in time",
  permission_denied: "Permission denied",
  not_docker: "The endpoint answered, but it isn't Docker",
  agent_offline: "The agent isn't connected",
  unknown: "Connection failed",
};

const GIB = 1024 ** 3;
export function formatBytes(bytes: number): string {
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(bytes >= 10 * GIB ? 0 : 1)} GiB`;
  return `${Math.round(bytes / 1024 ** 2)} MiB`;
}
