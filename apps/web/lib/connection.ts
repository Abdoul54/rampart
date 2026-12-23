import { ApiRequestError } from "./api/errors";
import { isAnotherUsers, leavePage, withPageUser } from "./page-user";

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
/** Something the user did while reconnecting was refused: the strip says so until it's back. */
let unsent = false;
const listeners = new Set<() => void>();
const changed = () => {
  for (const l of listeners) l();
};

export const connection = {
  get: () => status,
  hasUnsent: () => unsent,
  set(next: ConnectionStatus) {
    if (next === status) return;
    status = next;
    if (next === "online") unsent = false;
    changed();
  },
  /** An action (not a page reading data) didn't go out. */
  unsent() {
    if (unsent || status === "online") return;
    unsent = true;
    changed();
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

const NOT_SENT = "reconnecting";
export const RECONNECTING_MESSAGE = "Rampart is reconnecting. Try again once it's back.";

/** The request was never sent, because of an outage: the strip already says so. */
export function wasNotSent(error: unknown): boolean {
  return error instanceof ApiRequestError && error.code === NOT_SENT;
}

/**
 * fetch for the API clients: refuses while reconnecting (no request, so no
 * error in the console or the network log). Otherwise it goes out with the user
 * this page is for; if someone else has signed in since, the page reloads and
 * the caller never hears back, so nothing reports an error on the way out.
 */
export const guardedFetch: typeof fetch = (input, init) => {
  if (status === "reconnecting") {
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (method.toUpperCase() !== "GET") connection.unsent();
    return Promise.reject(new ApiRequestError(503, NOT_SENT, RECONNECTING_MESSAGE));
  }
  return fetch(input, withPageUser(input, init)).then(async (res) => {
    if (!(await isAnotherUsers(res))) return res;
    leavePage();
    return new Promise<Response>(() => {});
  });
};

/** A page asked for during an outage: opened once Rampart is back (ConnectionWatch). */
export const HELD_PAGE = "rampart:held-page";
export function holdPage(href: string): void {
  window.dispatchEvent(new CustomEvent(HELD_PAGE, { detail: href }));
}

/** Is the API up? Asked when the presence socket is refused, which may only be this tab's (too many tabs). */
export async function reachable(): Promise<boolean> {
  try {
    return (await fetch("/api/health", { cache: "no-store", signal: AbortSignal.timeout(3000) })).ok;
  } catch {
    return false;
  }
}
