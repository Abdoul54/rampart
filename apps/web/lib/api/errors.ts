import { type ApiIssue, parseApiError } from "@bulkhead/shared";

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues: ApiIssue[] | undefined;

  constructor(status: number, code: string, message: string, issues?: ApiIssue[]) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

type JsonResponse = { ok: boolean; status: number; json(): Promise<unknown> };

/** Return the typed JSON body of a Hono RPC response, or throw ApiRequestError. */
export async function unwrap<R extends JsonResponse>(res: R): Promise<Awaited<ReturnType<R["json"]>>> {
  if (!res.ok) {
    const body = parseApiError(await res.json().catch(() => null));
    throw new ApiRequestError(
      res.status,
      body?.error.code ?? "internal",
      body?.error.message ?? `Request failed (${res.status})`,
      body?.error.issues,
    );
  }
  return (await res.json()) as Awaited<ReturnType<R["json"]>>;
}
