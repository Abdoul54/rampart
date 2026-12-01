import "server-only";
import { cache } from "react";
import { serverApi } from "./api/server";

/** Whether first-run setup is still open. Deduplicated per request. */
export const getSetupStatus = cache(async () => {
  const api = await serverApi();
  const res = await api.api.setup.status.$get();
  if (!res.ok) throw new Error(`GET /api/setup/status failed with ${res.status}`);
  return res.json();
});

/** The signed-in user with roles and permissions, or null. Deduplicated per request. */
export const getMe = cache(async () => {
  const api = await serverApi();
  const res = await api.api.me.$get();
  if (!res.ok) {
    if ((res.status as number) === 401) return null;
    throw new Error(`GET /api/me failed with ${res.status}`);
  }
  return res.json();
});

/** Environments the user can read (the API filters by role grants). */
export const getEnvironments = cache(async () => {
  const api = await serverApi();
  const res = await api.api.environments.$get();
  if (!res.ok) throw new Error(`GET /api/environments failed with ${res.status}`);
  return (await res.json()).environments;
});

/** One environment, or null if it doesn't exist or the user can't read it. */
export const getEnvironment = cache(async (envId: string) => {
  const api = await serverApi();
  const res = await api.api.environments[":envId"].$get({ param: { envId } });
  if (!res.ok) {
    const status = res.status as number;
    if (status === 403 || status === 404) return null;
    throw new Error(`GET /api/environments/:id failed with ${status}`);
  }
  return (await res.json()).environment;
});
