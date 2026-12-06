import type { StackDetail, StackJob, StackJobKind, StackJobLog, StackJobRecord, StackStatus, StackValidation } from "@rampart/shared";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api/client";
import { ApiRequestError, unwrap } from "./api/errors";

export const stackKeys = {
  all: (envId: string) => ["stacks", envId] as const,
  list: (envId: string) => [...stackKeys.all(envId), "list"] as const,
  detail: (envId: string, id: string) => [...stackKeys.all(envId), "detail", id] as const,
  jobs: (envId: string, id: string) => [...stackKeys.all(envId), "jobs", id] as const,
  log: (envId: string, id: string, jobId: string) => [...stackKeys.all(envId), "jobs", id, jobId] as const,
};

const s = (envId: string) => api.api.environments[":envId"].stacks;

export const stacksQuery = (envId: string) =>
  queryOptions({
    queryKey: stackKeys.list(envId),
    queryFn: async () => unwrap(await s(envId).$get({ param: { envId } })),
    refetchInterval: 10_000,
  });

export const stackQuery = (envId: string, id: string) =>
  queryOptions({
    queryKey: stackKeys.detail(envId, id),
    queryFn: async (): Promise<StackDetail> =>
      (await unwrap(await s(envId)[":stackId"].$get({ param: { envId, stackId: id } }))).stack,
    // Stop polling once it's gone (deleted by someone else).
    refetchInterval: (query) => (isGone(query.state.error) ? false : 5_000),
    retry: (count, error) => !isGone(error) && count < 3,
  });

/** Finished operations whose output was kept (the last few), newest first. */
export const stackJobsQuery = (envId: string, id: string) =>
  queryOptions({
    queryKey: stackKeys.jobs(envId, id),
    queryFn: async (): Promise<StackJobRecord[]> =>
      (await unwrap(await s(envId)[":stackId"].jobs.$get({ param: { envId, stackId: id } }))).jobs,
  });

/** One kept log. It never changes once written. */
export const stackJobLogQuery = (envId: string, id: string, jobId: string) =>
  queryOptions({
    queryKey: stackKeys.log(envId, id, jobId),
    queryFn: async (): Promise<StackJobLog> =>
      unwrap(await s(envId)[":stackId"].jobs[":jobId"].$get({ param: { envId, stackId: id, jobId } })),
    // A finished job's output never changes; a running one's is saved every few seconds.
    staleTime: (q) => (q.state.data?.job.status === "running" ? 0 : Infinity),
    refetchInterval: (q) => (q.state.data?.job.status === "running" ? 3000 : false),
    retry: (count, error) => !(error instanceof ApiRequestError && error.status === 404) && count < 2,
  });

/** Where a stack job's output can be read: the stack's Output tab, that run selected. */
export const jobLogHref = (envId: string, stackId: string, jobId: string) =>
  `/env/${envId}/stacks/${stackId}?${new URLSearchParams({ tab: "output", job: jobId })}`;

export function isGone(error: unknown): boolean {
  return error instanceof ApiRequestError && (error.status === 404 || error.status === 403);
}

export type StackJobAction = Exclude<StackJobKind, "down">;

export const stackApi = {
  validate: async (envId: string, body: { composeYaml: string; env?: string; stackId?: string; name?: string }): Promise<StackValidation> =>
    (await unwrap(await s(envId).validate.$post({ param: { envId }, json: body }))).result,
  create: async (envId: string, body: { name: string; composeYaml: string; env?: string }) =>
    (await unwrap(await s(envId).$post({ param: { envId }, json: body }))).stack,
  update: async (envId: string, id: string, body: { composeYaml: string; env?: string | null }) =>
    (await unwrap(await s(envId)[":stackId"].$put({ param: { envId, stackId: id }, json: body }))).stack,
  remove: async (envId: string, id: string, confirmName: string) =>
    unwrap(await s(envId)[":stackId"].$delete({ param: { envId, stackId: id }, json: { confirmName } })),
  /**
   * Deploy and redeploy need `acknowledgedFindings`: how many blocking and
   * warning gate items the user saw. `override`: break-glass past a block (admins).
   */
  run: async (
    envId: string,
    id: string,
    action: StackJobAction,
    opts: { force?: boolean; acknowledgedFindings?: number | undefined; override?: { reason: string; blockingKeys: string[] } | undefined } = {},
  ): Promise<StackJob> => {
    const route = s(envId)[":stackId"][action];
    const { force, acknowledgedFindings, override } = opts;
    const json = { ...(force ? { force } : {}), ...(acknowledgedFindings !== undefined ? { acknowledgedFindings } : {}), ...(override ? { override } : {}) };
    return (await unwrap(await route.$post({ param: { envId, stackId: id }, json } as never))).job as StackJob;
  },
  down: async (envId: string, id: string, body: { confirmName: string; removeVolumes: boolean; force?: boolean }): Promise<StackJob> =>
    (await unwrap(await s(envId)[":stackId"].down.$post({ param: { envId, stackId: id }, json: body }))).job,
};

export const JOB_LABEL: Record<StackJobKind, string> = {
  deploy: "Deploy",
  redeploy: "Redeploy",
  pull: "Pull images",
  stop: "Stop",
  start: "Start",
  down: "Down",
};

export const STATUS_LABEL: Record<StackStatus, string> = {
  running: "Running",
  partial: "Partly running",
  stopped: "Stopped",
  down: "Down",
  unknown: "Unknown",
};

export const NEW_STACK_TEMPLATE = `services:
  web:
    image: nginx:1.27-alpine
    ports:
      - "8080:80"
    restart: unless-stopped
`;
