import type { ContainerAction, ContainerDetail, ContainerSummary } from "@bulkhead/shared";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api/client";
import { unwrap } from "./api/errors";

export const containerKeys = {
  all: (envId: string) => ["containers", envId] as const,
  list: (envId: string) => [...containerKeys.all(envId), "list"] as const,
  stats: (envId: string) => [...containerKeys.all(envId), "stats"] as const,
  detail: (envId: string, id: string) => [...containerKeys.all(envId), "detail", id] as const,
  detailStats: (envId: string, id: string) => [...containerKeys.all(envId), "detail", id, "stats"] as const,
};

const c = (envId: string) => api.api.environments[":envId"].containers;

export const containersQuery = (envId: string) =>
  queryOptions({
    queryKey: containerKeys.list(envId),
    queryFn: async (): Promise<ContainerSummary[]> =>
      (await unwrap(await c(envId).$get({ param: { envId } }))).containers,
    refetchInterval: 10_000,
  });

export const containerStatsQuery = (envId: string) =>
  queryOptions({
    queryKey: containerKeys.stats(envId),
    queryFn: async () => unwrap(await c(envId).stats.$get({ param: { envId } })),
    refetchInterval: 10_000,
  });

export const containerQuery = (envId: string, id: string) =>
  queryOptions({
    queryKey: containerKeys.detail(envId, id),
    queryFn: async (): Promise<ContainerDetail> =>
      (await unwrap(await c(envId)[":id"].$get({ param: { envId, id } }))).container,
    refetchInterval: 10_000,
  });

export const containerDetailStatsQuery = (envId: string, id: string) =>
  queryOptions({
    queryKey: containerKeys.detailStats(envId, id),
    queryFn: async () => (await unwrap(await c(envId)[":id"].stats.$get({ param: { envId, id } }))).stats,
    refetchInterval: 10_000,
  });

export const containerApi = {
  act: async (envId: string, id: string, action: ContainerAction, force = false) => {
    const route = c(envId)[":id"][action];
    return unwrap(await route.$post({ param: { envId, id }, json: force ? { force } : {} } as never));
  },
  remove: async (envId: string, id: string, body: { confirmName: string; force?: boolean; removeVolumes?: boolean }) =>
    unwrap(await c(envId)[":id"].$delete({ param: { envId, id }, json: body })),
  reveal: async (envId: string, id: string, name: string) =>
    (await unwrap(await c(envId)[":id"].env.reveal.$post({ param: { envId, id }, json: { name } }))).value,
};

export const ACTION_LABEL: Record<ContainerAction, string> = {
  start: "Start",
  stop: "Stop",
  restart: "Restart",
  kill: "Kill",
};

export const ACTION_DONE: Record<ContainerAction, string> = {
  start: "started",
  stop: "stopped",
  restart: "restarted",
  kill: "killed",
};

export function formatPorts(ports: ContainerSummary["ports"]): string {
  return ports
    .map((p) => (p.publicPort ? `${p.publicPort}→${p.privatePort}/${p.type}` : `${p.privatePort}/${p.type}`))
    .join(", ");
}

export function isRunning(c: Pick<ContainerSummary, "state">) {
  return c.state === "running" || c.state === "restarting" || c.state === "paused";
}
