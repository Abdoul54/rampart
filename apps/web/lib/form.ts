export type FieldErrors = Partial<Record<string, string>>;

/** A Zod issue (path array) or an API issue (dotted path string). */
type Issue = { path: string | readonly PropertyKey[]; message: string };

/** First message per top-level field. */
export function toFieldErrors(issues: readonly Issue[]): FieldErrors {
  const errors: FieldErrors = {};
  for (const issue of issues) {
    const key = typeof issue.path === "string" ? issue.path.split(".")[0] : String(issue.path[0] ?? "");
    if (key && !errors[key]) errors[key] = issue.message;
  }
  return errors;
}
