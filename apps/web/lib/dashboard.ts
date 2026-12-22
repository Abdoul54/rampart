import type {
  EnvironmentChanges,
  FleetRow,
  Onboarding,
  OnboardingStepId,
  PostureTrend,
} from "@rampart/shared";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api/client";
import { unwrap } from "./api/errors";

export const dashboardKeys = {
  fleet: ["fleet"] as const,
  trend: (envId: string, days: number) =>
    ["dashboard", envId, "trend", days] as const,
  changes: (envId: string) => ["dashboard", envId, "changes"] as const,
  onboarding: ["onboarding"] as const,
};

const d = () => api.api.environments[":envId"].dashboard;

export const fleetQuery = () =>
  queryOptions({
    queryKey: dashboardKeys.fleet,
    queryFn: async (): Promise<FleetRow[]> =>
      (await unwrap(await api.api.fleet.$get())).environments as FleetRow[],
    refetchInterval: 30_000,
  });

export const trendQuery = (envId: string, days: 30 | 90) =>
  queryOptions({
    queryKey: dashboardKeys.trend(envId, days),
    queryFn: async (): Promise<PostureTrend> =>
      (
        await unwrap(
          await d().trend.$get({
            param: { envId },
            query: { days: String(days) },
          } as never),
        )
      ).trend as PostureTrend,
    staleTime: 5 * 60_000,
  });

export const changesQuery = (envId: string) =>
  queryOptions({
    queryKey: dashboardKeys.changes(envId),
    queryFn: async (): Promise<EnvironmentChanges> =>
      (await unwrap(await d().changes.$get({ param: { envId } })))
        .changes as EnvironmentChanges,
    refetchInterval: 60_000,
  });

export const onboardingQuery = () =>
  queryOptions({
    queryKey: dashboardKeys.onboarding,
    queryFn: async (): Promise<Onboarding> =>
      (await unwrap(await api.api.me.onboarding.$get()))
        .onboarding as Onboarding,
    staleTime: 30_000,
  });

export const onboardingApi = {
  postureViewed: async (): Promise<Onboarding> =>
    (await unwrap(await api.api.me.onboarding["posture-viewed"].$post()))
      .onboarding as Onboarding,
  dismiss: async (): Promise<Onboarding> =>
    (await unwrap(await api.api.me.onboarding.dismiss.$post()))
      .onboarding as Onboarding,
};

export const ONBOARDING_LABEL: Record<
  OnboardingStepId,
  { title: string; hint: string }
> = {
  environment: {
    title: "Connect an environment",
    hint: "Rampart has reached a Docker host.",
  },
  scan: {
    title: "Finish a first image scan",
    hint: "Vulnerabilities and secrets in the images you run.",
  },
  posture: {
    title: "Review the posture",
    hint: "Open the Posture page and look at the open findings.",
  },
  risk: {
    title: "Accept or fix a first risk",
    hint: "Fix a finding, or accept it with a reason and an expiry.",
  },
  invite: { title: "Invite a teammate", hint: "Give someone else a role." },
  two_factor: {
    title: "Turn on two-factor",
    hint: "A code from your phone when you log in, so a stolen password isn't enough.",
  },
};

/**
 * A UTC day (YYYY-MM-DD) in the viewer's locale. Snapshot days are UTC days:
 * formatting them in UTC keeps the day from shifting by a timezone.
 */
export function formatDay(
  day: string,
  opts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" },
): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    ...opts,
    timeZone: "UTC",
  });
}

/** A timestamp in the viewer's local time. */
export function formatLocal(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
