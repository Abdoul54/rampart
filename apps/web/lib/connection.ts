import { ApiRequestError } from "./api/errors";

/**
 * Whether the browser can reach the Rampart API, as the presence socket sees
 * it (ConnectionWatch, which also hands this to TanStack Query). While it
 * can't, every query pauses (they resume and refetch when it's back), and
 * requests made anyway (a button, the session check) fail at once with a calm
 * message instead of reaching a dead server and leaving a raw 500 behind.
 * No React or TanStack import here: server components import the API client.
 */
export type ConnectionStatus = "online" | "reconnecting";

let status: ConnectionStatus = "online";
const listeners = new Set<() => void>();

export const connection = {
  get: () => status,
  set(next: ConnectionStatus) {
    if (next === status) return;
    status = next;
    for (const l of listeners) l();
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

export const RECONNECTING_MESSAGE = "Rampart is reconnecting. Try again once it's back.";

/**
 * fetch for the API clients: refuses while reconnecting (no request, so no
 * error in the console or the network log), passes through otherwise.
 */
export const guardedFetch: typeof fetch = (input, init) => {
  if (status === "reconnecting") return Promise.reject(new ApiRequestError(503, "reconnecting", RECONNECTING_MESSAGE));
  return fetch(input, init);
};
