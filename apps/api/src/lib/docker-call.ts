import { isTunnelKind } from "@rampart/tunnel";
import { DOCKER_TIMEOUT_MS, withTimeout } from "../modules/environments/docker.ts";
import { AppError, errors } from "./errors.ts";

export function dockerMessage(error: unknown): string {
  const e = error as { json?: { message?: unknown }; reason?: unknown; message?: unknown };
  const message = e?.json?.message ?? e?.reason ?? e?.message ?? "Docker error";
  return String(message).slice(0, 300);
}

export const AGENT_READ_ONLY_MESSAGE = "This agent is read-only: it shows this host but refuses changes, exec and attach";

/**
 * The tunnel's own answer (an agent environment), when the request never
 * reached Docker: say why instead of passing the status on as a Docker error.
 */
export function mapTunnelError(error: unknown): AppError | null {
  const kind = (error as { json?: { tunnel?: unknown } })?.json?.tunnel;
  if (!isTunnelKind(kind)) return null;
  const message = dockerMessage(error);
  switch (kind) {
    case "read_only":
      return new AppError(403, "agent_read_only", AGENT_READ_ONLY_MESSAGE);
    case "refused":
      return errors.forbidden(message);
    case "busy":
    case "rate":
      return new AppError(429, "rate_limited", message);
    case "too_large":
      return new AppError(413, "payload_too_large", message);
    case "offline":
    case "unreachable":
    case "failed":
      return errors.dockerUnavailable(message);
  }
}

/** Docker/network failure -> API error. `notFound` names what was missing. */
export function mapDockerError(error: unknown, notFound = "Not found"): AppError {
  if (error instanceof AppError) return error;
  const tunnel = mapTunnelError(error);
  if (tunnel) return tunnel;
  const status = (error as { statusCode?: unknown })?.statusCode;
  if (typeof status !== "number") return errors.dockerUnavailable();
  if (status === 404) return errors.notFound(notFound);
  if (status === 409) return errors.conflict(dockerMessage(error));
  if (status === 400) return errors.badRequest(dockerMessage(error));
  return new AppError(502, "internal", `Docker refused the request: ${dockerMessage(error)}`);
}

/** A Docker call with a hard timeout and mapped errors. */
export async function callDocker<T>(call: () => Promise<T>, opts: { ms?: number; notFound?: string } = {}): Promise<T> {
  try {
    return await withTimeout(call(), opts.ms ?? DOCKER_TIMEOUT_MS);
  } catch (error) {
    throw mapDockerError(error, opts.notFound);
  }
}
