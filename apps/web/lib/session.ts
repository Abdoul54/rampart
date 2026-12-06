import "server-only";
import { redirect } from "next/navigation";
import { cache } from "react";
import { serverApi } from "./api/server";

/** Whether first-run setup is still open. Deduplicated per request. */
export const getSetupStatus = cache(async () => {
  const api = await serverApi();
  const res = await api.api.setup.status.$get();
  if (!res.ok) throw new Error(`GET /api/setup/status failed with ${res.status}`);
  return res.json();
});

/**
 * No valid session: go to setup (first run) or login. Next renders layouts and
 * pages in parallel, so a page's fetch can see the 401 before the dashboard
 * layout redirects; every helper below calls this on 401 rather than throwing,
 * and the same applies when a session expires mid-use.
 */
export async function redirectToSignIn(): Promise<never> {
  const { needsSetup } = await getSetupStatus();
  redirect(needsSetup ? "/setup" : "/login");
}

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
  if ((res.status as number) === 401) return redirectToSignIn();
  // Every role can read environments, so a 403 means an admin past the 2FA
  // grace period: the layout shows only enrolment, and pages rendered alongside
  // it get nothing.
  if ((res.status as number) === 403) return [];
  if (!res.ok) throw new Error(`GET /api/environments failed with ${res.status}`);
  return (await res.json()).environments;
});

/** One environment, or null if it doesn't exist or the user can't read it. */
export const getEnvironment = cache(async (envId: string) => {
  const api = await serverApi();
  const res = await api.api.environments[":envId"].$get({ param: { envId } });
  if (!res.ok) {
    const status = res.status as number;
    if (status === 401) return redirectToSignIn();
    if (status === 403 || status === 404) return null;
    throw new Error(`GET /api/environments/:id failed with ${status}`);
  }
  return (await res.json()).environment;
});

/** Live container list, or null when Docker is unreachable (the client shows why). */
export const getContainers = cache(async (envId: string) => {
  const api = await serverApi();
  const res = await api.api.environments[":envId"].containers.$get({ param: { envId } });
  if ((res.status as number) === 401) return redirectToSignIn();
  if (!res.ok) return null;
  return (await res.json()).containers;
});

/** One container (reduced, redacted view), or null if missing or forbidden. */
export const getContainer = cache(async (envId: string, id: string) => {
  const api = await serverApi();
  const res = await api.api.environments[":envId"].containers[":id"].$get({ param: { envId, id } });
  if ((res.status as number) === 401) return redirectToSignIn();
  if (!res.ok) return null;
  return (await res.json()).container;
});

/** Stacks list for the environment (status comes live from Docker). */
export const getStacks = cache(async (envId: string) => {
  const api = await serverApi();
  const res = await api.api.environments[":envId"].stacks.$get({ param: { envId } });
  const status = res.status as number;
  if (status === 401) return redirectToSignIn();
  if (status === 403 || status === 404) return null;
  if (!res.ok) throw new Error(`GET /api/environments/:id/stacks failed with ${status}`);
  return res.json();
});

/** One stack, or null if missing or forbidden. The compose file is included for operators and admins only. */
export const getStack = cache(async (envId: string, stackId: string) => {
  const api = await serverApi();
  const res = await api.api.environments[":envId"].stacks[":stackId"].$get({ param: { envId, stackId } });
  if ((res.status as number) === 401) return redirectToSignIn();
  if (!res.ok) return null;
  return (await res.json()).stack;
});

/** Images, volumes or networks; null when Docker is unreachable or access is denied (the page says why). */
export const getImages = cache(async (envId: string) => {
  const api = await serverApi();
  const res = await api.api.environments[":envId"].images.$get({ param: { envId } });
  if ((res.status as number) === 401) return redirectToSignIn();
  return res.ok ? (await res.json()).images : null;
});

export const getVolumes = cache(async (envId: string) => {
  const api = await serverApi();
  const res = await api.api.environments[":envId"].volumes.$get({ param: { envId } });
  if ((res.status as number) === 401) return redirectToSignIn();
  return res.ok ? (await res.json()).volumes : null;
});

export const getNetworks = cache(async (envId: string) => {
  const api = await serverApi();
  const res = await api.api.environments[":envId"].networks.$get({ param: { envId } });
  if ((res.status as number) === 401) return redirectToSignIn();
  return res.ok ? (await res.json()).networks : null;
});

export const getImage = cache(async (envId: string, id: string) => {
  const api = await serverApi();
  const res = await api.api.environments[":envId"].images[":id"].$get({ param: { envId, id } });
  if ((res.status as number) === 401) return redirectToSignIn();
  if (!res.ok) return null;
  return (await res.json()).image;
});

export const getVolume = cache(async (envId: string, name: string) => {
  const api = await serverApi();
  const res = await api.api.environments[":envId"].volumes[":name"].$get({ param: { envId, name } });
  if ((res.status as number) === 401) return redirectToSignIn();
  if (!res.ok) return null;
  return (await res.json()).volume;
});

export const getNetwork = cache(async (envId: string, id: string) => {
  const api = await serverApi();
  const res = await api.api.environments[":envId"].networks[":id"].$get({ param: { envId, id } });
  if ((res.status as number) === 401) return redirectToSignIn();
  if (!res.ok) return null;
  return (await res.json()).network;
});

/** All users (users:read), or null when forbidden. */
export const getUsers = cache(async () => {
  const api = await serverApi();
  const res = await api.api.users.$get();
  const status = res.status as number;
  if (status === 401) return redirectToSignIn();
  if (status === 403) return null;
  if (!res.ok) throw new Error(`GET /api/users failed with ${status}`);
  return (await res.json()).users;
});

/** One user (users:read), or null when missing or forbidden. */
export const getUser = cache(async (id: string) => {
  const api = await serverApi();
  const res = await api.api.users[":id"].$get({ param: { id } });
  const status = res.status as number;
  if (status === 401) return redirectToSignIn();
  if (status === 403 || status === 404) return null;
  if (!res.ok) throw new Error(`GET /api/users/:id failed with ${status}`);
  return (await res.json()).user;
});

/** Instance settings (users:read), or null when forbidden. */
export const getSettings = cache(async () => {
  const api = await serverApi();
  const res = await api.api.settings.$get();
  const status = res.status as number;
  if (status === 401) return redirectToSignIn();
  if (!res.ok) return null;
  return (await res.json()).settings;
});

/** One notification channel (notifications:manage), or null when missing or forbidden. */
export const getNotificationChannel = cache(async (id: string) => {
  const api = await serverApi();
  const res = await api.api.notifications.channels[":id"].$get({ param: { id } });
  const status = res.status as number;
  if (status === 401) return redirectToSignIn();
  if (status === 403 || status === 404) return null;
  if (!res.ok) throw new Error(`GET /api/notifications/channels/:id failed with ${status}`);
  return (await res.json()).channel;
});
