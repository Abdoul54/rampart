import { pageUserQuery } from "./page-user";

/**
 * URL for a Rampart WebSocket path, with the user this page is for (page-user.ts). Same-origin in production; in dev, the
 * API's port on the same hostname (so the session cookie is sent).
 */
export function wsUrl(path: string, query: Record<string, string | number | boolean | undefined> = {}): string {
  const { protocol, hostname, host } = window.location;
  const scheme = protocol === "https:" ? "wss:" : "ws:";
  const devPort = process.env.NEXT_PUBLIC_WS_PORT;
  const authority = devPort ? `${hostname}:${devPort}` : host;
  const qs = new URLSearchParams(
    Object.entries({ ...query, ...pageUserQuery() })
      .filter(([, v]) => v !== undefined && v !== "")
      .map(([k, v]) => [k, String(v)]),
  );
  return `${scheme}//${authority}${path}${qs.size ? `?${qs}` : ""}`;
}

/** Human text for our WebSocket close codes. */
export const CLOSE_REASON: Record<string, string> = {
  session_revoked: "Your session ended. Log in again to continue.",
  permission_revoked: "You no longer have access to this.",
  idle_timeout: "Closed after 15 minutes without input.",
  max_duration: "Closed after the 1 hour limit.",
  start_failed: "The shell couldn't start.",
  server_shutdown: "Rampart is restarting. Reconnect in a moment.",
  api_shutdown: "Rampart is restarting. Reconnect in a moment.",
  process_exited: "The shell exited.",
  client_closed: "Disconnected.",
};
