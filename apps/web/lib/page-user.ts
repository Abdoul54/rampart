import { PAGE_USER, parseApiError } from "@rampart/shared";

/*
 * The user this page was loaded for. A browser has one session cookie for all
 * its tabs: once someone else signs in, a tab left open still shows the first
 * person's data, and would act as the second. So every request and stream says
 * whose page it comes from, the API refuses it when the session is someone
 * else's, and a page that loads tells the other tabs. Such a tab reloads:
 * nothing of the first person stays in memory.
 * No React import here: server components import the API client.
 */

let owner: string | null = null;
let beforeLeaving: () => void = () => {};

/** This page is `userId`'s from here on. Returns how to let go of it (it leaves the signed-in pages). */
export function claimPage(userId: string, /** Unsaved work can't hold the page back. */ onLeave: () => void = () => {}): () => void {
  owner = userId;
  beforeLeaving = onLeave;
  return () => {
    owner = null;
    beforeLeaving = () => {};
  };
}

/** A full load, by way of the login page, which goes on to whoever is signed in. */
export function leavePage(): void {
  beforeLeaving();
  window.location.replace("/login");
}

export function withPageUser(input: RequestInfo | URL, init?: RequestInit): RequestInit | undefined {
  if (!owner) return init;
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set(PAGE_USER.header, owner);
  return { ...init, headers };
}

/** For a stream's address: a WebSocket can't have headers. */
export function pageUserQuery(): Record<string, string> {
  return owner ? { [PAGE_USER.param]: owner } : {};
}

/** The API refused a request because someone else is signed in now. */
export async function isAnotherUsers(res: Response): Promise<boolean> {
  if (!owner || res.status !== 409) return false;
  return parseApiError(await res.clone().json().catch(() => null))?.error.code === "session_changed";
}

const CHANNEL = "rampart:signed-in";

/** Tells the other tabs who is signed in, as this page was just loaded for them, and leaves when one says it's someone else. */
export function watchOtherTabs(userId: string): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent) => {
    if (typeof event.data === "string" && event.data !== userId) leavePage();
  };
  channel.postMessage(userId);
  return () => channel.close();
}
