import type { ApiError, ApiIssue, ErrorCode } from "@rampart/shared";
import type { ErrorHandler, NotFoundHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AppEnv } from "./context.ts";
import { logServerError } from "./server-errors.ts";

/** Expected failures. Thrown from handlers/middleware, rendered by `onError`. */
export class AppError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: ErrorCode;
  readonly issues: ApiIssue[] | undefined;

  constructor(status: ContentfulStatusCode, code: ErrorCode, message: string, issues?: ApiIssue[]) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

export const errors = {
  badRequest: (message = "Bad request") => new AppError(400, "bad_request", message),
  validation: (issues: ApiIssue[]) =>
    new AppError(400, "validation_failed", "Request validation failed", issues),
  unauthorized: (message = "Authentication required") =>
    new AppError(401, "unauthorized", message),
  forbidden: (message = "You do not have permission to do this") =>
    new AppError(403, "forbidden", message),
  notFound: (message = "Not found") => new AppError(404, "not_found", message),
  sessionChanged: () => new AppError(409, "session_changed", "Someone else has signed in to Rampart in this browser. Reload the page to go on as them."),
  conflict: (message: string) => new AppError(409, "conflict", message),
  payloadTooLarge: () => new AppError(413, "payload_too_large", "Request body is too large"),
  dockerUnavailable: (message = "The Docker engine for this environment is unreachable") =>
    new AppError(503, "docker_unavailable", message),
};

export function errorBody(code: ErrorCode, message: string, issues?: ApiIssue[]): ApiError {
  return { error: { code, message, ...(issues ? { issues } : {}) } };
}

function codeForStatus(status: number): ErrorCode {
  switch (status) {
    case 400:
      return "bad_request";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 413:
      return "payload_too_large";
    case 429:
      return "rate_limited";
    default:
      return status >= 500 ? "internal" : "bad_request";
  }
}

export const onError: ErrorHandler<AppEnv> = (err, c) => {
  if (err instanceof AppError) {
    if (err.status === 500) logServerError(c, err);
    return c.json(errorBody(err.code, err.message, err.issues), err.status);
  }
  if (err instanceof HTTPException && err.status < 500) {
    return c.json(errorBody(codeForStatus(err.status), err.message || "Bad request"), err.status);
  }
  // Unexpected: log server-side, never echo internals to the client.
  logServerError(c, err);
  return c.json(errorBody("internal", "Internal server error"), 500);
};

export const onNotFound: NotFoundHandler = (c) =>
  c.json(errorBody("not_found", "Not found"), 404);
