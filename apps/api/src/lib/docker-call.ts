import { DOCKER_TIMEOUT_MS, withTimeout } from "../modules/environments/docker.ts";
import { AppError, errors } from "./errors.ts";

export function dockerMessage(error: unknown): string {
  const e = error as { json?: { message?: unknown }; reason?: unknown; message?: unknown };
  const message = e?.json?.message ?? e?.reason ?? e?.message ?? "Docker error";
  return String(message).slice(0, 300);
}

/** Docker/network failure -> API error. `notFound` names what was missing. */
export function mapDockerError(error: unknown, notFound = "Not found"): AppError {
  if (error instanceof AppError) return error;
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
