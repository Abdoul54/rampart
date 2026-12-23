import { describeError } from "@rampart/shared";

/**
 * What the UI server logs when a page fails, in the same form as the API's
 * entries (apps/api/src/lib/server-errors.ts). The request id is the API's:
 * its proxy sets the header, so both entries of one request have the same.
 */
export function requestErrorEntry(
  error: unknown,
  request: { path: string; method: string; headers: Record<string, string | string[] | undefined> },
  context: { routePath: string },
): string {
  const sent = request.headers["x-request-id"];
  const id = typeof sent === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(sent) ? sent : "unknown";
  return `[web] 500 ${request.method} ${context.routePath} (request ${id})\n  ${describeError(error)}`;
}
