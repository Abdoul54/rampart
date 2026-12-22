import { z } from "zod";

/**
 * Error codes the API can return. The HTTP status carries the class of
 * failure, the code lets clients branch without parsing messages.
 */
export const ERROR_CODES = [
  "bad_request",
  "validation_failed",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "payload_too_large",
  "rate_limited",
  "docker_unavailable",
  "two_factor_required",
  "link_invalid",
  "policy_blocked",
  "agent_read_only",
  "internal",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const apiIssueSchema = z.object({
  path: z.string(),
  message: z.string(),
});

export type ApiIssue = z.infer<typeof apiIssueSchema>;

/** Shape of every non-2xx JSON body returned by the API. */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.enum(ERROR_CODES),
    message: z.string(),
    issues: z.array(apiIssueSchema).optional(),
  }),
});

export type ApiError = z.infer<typeof apiErrorSchema>;

/** Parse an unknown response body into an ApiError, or null if it is not one. */
export function parseApiError(body: unknown): ApiError | null {
  const parsed = apiErrorSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}
