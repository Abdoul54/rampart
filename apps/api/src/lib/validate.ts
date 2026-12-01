import type { ApiIssue } from "@bulkhead/shared";
import { zValidator } from "@hono/zod-validator";
import type { ValidationTargets } from "hono";
import type { $ZodIssue, $ZodType } from "zod/v4/core";
import { errors } from "./errors.ts";

export function toIssues(issues: readonly $ZodIssue[]): ApiIssue[] {
  // Zod 4 issues carry no input values, so passwords never end up in a response.
  return issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
}

/**
 * zValidator with Bulkhead's error shape. Keeps Hono RPC input inference intact.
 */
export const validate = <T extends $ZodType, Target extends keyof ValidationTargets>(
  target: Target,
  schema: T,
) =>
  zValidator(target, schema, (result) => {
    if (!result.success) {
      throw errors.validation(toIssues(result.error.issues));
    }
  });
