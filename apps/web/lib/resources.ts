import type {
  ImageDetail,
  ImagePruneMode,
  ImagePullJob,
  ImageSummary,
  NetworkDetail,
  NetworkSummary,
  PrunePreview,
  PruneResult,
  VolumeDetail,
  VolumeSizes,
  VolumeSummary,
} from "@bulkhead/shared";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api/client";
import { ApiRequestError, unwrap } from "./api/errors";

export type ResourceKind = "images" | "volumes" | "networks";

export const resourceKeys = {
  all: (envId: string, kind: ResourceKind) => [kind, envId] as const,
  list: (envId: string, kind: ResourceKind) => [kind, envId, "list"] as const,
  detail: (envId: string, kind: ResourceKind, id: string) => [kind, envId, "detail", id] as const,
  preview: (envId: string, kind: ResourceKind, option: string) => [kind, envId, "prune-preview", option] as const,
  sizes: (envId: string) => ["volumes", envId, "sizes"] as const,
  pulls: (envId: string) => ["images", envId, "pulls"] as const,
};

const env = (envId: string) => api.api.environments[":envId"];

/** Stop polling a detail once it's gone (removed by someone else). */
export function isGone(error: unknown): boolean {
  return error instanceof ApiRequestError && (error.status === 404 || error.status === 403);
}
const detailPolling = {
  refetchInterval: (query: { state: { error: unknown } }) => (isGone(query.state.error) ? false : 10_000),
  retry: (count: number, error: unknown) => !isGone(error) && count < 3,
};

export const imagesQuery = (envId: string) =>
  queryOptions({
    queryKey: resourceKeys.list(envId, "images"),
    queryFn: async (): Promise<ImageSummary[]> => (await unwrap(await env(envId).images.$get({ param: { envId } }))).images,
    refetchInterval: 15_000,
  });

export const imageQuery = (envId: string, id: string) =>
  queryOptions({
    queryKey: resourceKeys.detail(envId, "images", id),
    queryFn: async (): Promise<ImageDetail> => (await unwrap(await env(envId).images[":id"].$get({ param: { envId, id } }))).image,
    ...detailPolling,
  });

export const pullsQuery = (envId: string) =>
  queryOptions({
    queryKey: resourceKeys.pulls(envId),
    queryFn: async (): Promise<ImagePullJob[]> => (await unwrap(await env(envId).images.pulls.$get({ param: { envId } }))).pulls,
    refetchInterval: 5_000,
  });

export const volumesQuery = (envId: string) =>
  queryOptions({
    queryKey: resourceKeys.list(envId, "volumes"),
    queryFn: async (): Promise<VolumeSummary[]> => (await unwrap(await env(envId).volumes.$get({ param: { envId } }))).volumes,
    refetchInterval: 15_000,
  });

export const volumeQuery = (envId: string, name: string) =>
  queryOptions({
    queryKey: resourceKeys.detail(envId, "volumes", name),
    queryFn: async (): Promise<VolumeDetail> => (await unwrap(await env(envId).volumes[":name"].$get({ param: { envId, name } }))).volume,
    ...detailPolling,
  });

/** On demand: `docker system df` can take seconds. */
export const volumeSizesQuery = (envId: string) =>
  queryOptions({
    queryKey: resourceKeys.sizes(envId),
    queryFn: async (): Promise<VolumeSizes | null> => (await unwrap(await env(envId).volumes.sizes.$get({ param: { envId } }))).sizes,
    staleTime: 60_000,
  });

export const networksQuery = (envId: string) =>
  queryOptions({
    queryKey: resourceKeys.list(envId, "networks"),
    queryFn: async (): Promise<NetworkSummary[]> => (await unwrap(await env(envId).networks.$get({ param: { envId } }))).networks,
    refetchInterval: 15_000,
  });

export const networkQuery = (envId: string, id: string) =>
  queryOptions({
    queryKey: resourceKeys.detail(envId, "networks", id),
    queryFn: async (): Promise<NetworkDetail> => (await unwrap(await env(envId).networks[":id"].$get({ param: { envId, id } }))).network,
    ...detailPolling,
  });

/** What a prune would delete. `option`: image mode, or "named" to include named volumes. */
export const prunePreviewQuery = (envId: string, kind: ResourceKind, option: string) =>
  queryOptions({
    queryKey: resourceKeys.preview(envId, kind, option),
    queryFn: async (): Promise<PrunePreview> => {
      const e = env(envId);
      if (kind === "images") {
        return (await unwrap(await e.images["prune-preview"].$get({ param: { envId }, query: { mode: option as ImagePruneMode } }))).preview;
      }
      if (kind === "volumes") {
        return (await unwrap(await e.volumes["prune-preview"].$get({ param: { envId }, query: { includeNamed: option === "named" ? "true" : "false" } }))).preview;
      }
      return (await unwrap(await e.networks["prune-preview"].$get({ param: { envId } }))).preview;
    },
    staleTime: 0,
    gcTime: 0,
  });

export const resourceApi = {
  pull: async (envId: string, ref: string): Promise<ImagePullJob> =>
    (await unwrap(await env(envId).images.pull.$post({ param: { envId }, json: { ref } }))).job,
  removeImage: async (envId: string, id: string, body: { confirmName: string; force?: boolean }) =>
    unwrap(await env(envId).images[":id"].$delete({ param: { envId, id }, json: body })),
  removeVolume: async (envId: string, name: string, confirmName: string) =>
    unwrap(await env(envId).volumes[":name"].$delete({ param: { envId, name }, json: { confirmName } })),
  removeNetwork: async (envId: string, id: string, confirmName: string) =>
    unwrap(await env(envId).networks[":id"].$delete({ param: { envId, id }, json: { confirmName } })),
  prune: async (envId: string, kind: ResourceKind, option: string, confirmName: string): Promise<PruneResult> => {
    const e = env(envId);
    if (kind === "images") {
      return (await unwrap(await e.images.prune.$post({ param: { envId }, json: { mode: option as ImagePruneMode, confirmName } }))).result;
    }
    if (kind === "volumes") {
      return (await unwrap(await e.volumes.prune.$post({ param: { envId }, json: { includeNamed: option === "named", confirmName } }))).result;
    }
    return (await unwrap(await e.networks.prune.$post({ param: { envId }, json: { confirmName } }))).result;
  },
};

/** 1.2 kB, 34 MB, 1.07 GB (decimal units, like the docker CLI). */
export function formatSize(bytes: number | null | undefined): string {
  if (bytes == null || bytes < 0) return "—";
  if (bytes < 1000) return `${bytes} B`;
  const units = ["kB", "MB", "GB", "TB"];
  let value = bytes / 1000;
  let i = 0;
  while (value >= 1000 && i < units.length - 1) {
    value /= 1000;
    i++;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
}

export const KIND_LABEL: Record<ResourceKind, { one: string; many: string }> = {
  images: { one: "image", many: "images" },
  volumes: { one: "volume", many: "volumes" },
  networks: { one: "network", many: "networks" },
};
