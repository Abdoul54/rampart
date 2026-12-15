import type { AgentEnrollmentView, AgentSetupView, AgentTrustMode, AgentView, EnvironmentView } from "@rampart/shared";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api/client";
import { unwrap } from "./api/errors";

export const agentKeys = {
  all: ["agents"] as const,
  setup: () => [...agentKeys.all, "setup"] as const,
  detail: (envId: string) => [...agentKeys.all, "detail", envId] as const,
};

/** Rampart's address, identity, current TLS pins and version (admins). */
export const agentSetupQuery = () =>
  queryOptions({
    queryKey: agentKeys.setup(),
    queryFn: async (): Promise<AgentSetupView> => (await unwrap(await api.api.environments.agents.setup.$get())).setup,
    staleTime: 60_000,
  });

/**
 * An agent environment's agent. `waiting`: an enrollment is out and the
 * dialog waits for the agent to enroll and connect, so it polls every 2 s.
 */
export const agentQuery = (envId: string, opts: { waiting?: boolean } = {}) =>
  queryOptions({
    queryKey: agentKeys.detail(envId),
    queryFn: async (): Promise<AgentView> =>
      (await unwrap(await api.api.environments[":envId"].agent.$get({ param: { envId } }))).agent,
    refetchInterval: opts.waiting ? 2_000 : 15_000,
  });

export const agentApi = {
  create: async (json: { name: string; url?: string; trust: AgentTrustMode }): Promise<{ environment: EnvironmentView; enrollment: AgentEnrollmentView }> =>
    unwrap(await api.api.environments.agents.$post({ json })),
  enroll: async (envId: string, json: { url?: string; trust: AgentTrustMode }): Promise<AgentEnrollmentView> =>
    (await unwrap(await api.api.environments[":envId"].agent.enrollment.$post({ param: { envId }, json }))).enrollment,
  revoke: async (envId: string, confirmName: string): Promise<AgentView> =>
    (await unwrap(await api.api.environments[":envId"].agent.revoke.$post({ param: { envId }, json: { confirmName } }))).agent,
};

/** Where agents should reach Rampart: the configured address, else this page's own origin when it's HTTPS. */
export function suggestedAgentUrl(setup: AgentSetupView | undefined): string {
  if (setup?.url) return setup.url;
  if (typeof window !== "undefined" && window.location.protocol === "https:") return window.location.origin;
  return "";
}

export const AGENT_STATE_LABEL: Record<AgentView["state"], string> = {
  enrolled: "Enrolled",
  pending: "Waiting for enrollment",
  revoked: "Revoked",
};

export const AGENT_MODE_LABEL = { full: "Full", "read-only": "Read-only" } as const;
