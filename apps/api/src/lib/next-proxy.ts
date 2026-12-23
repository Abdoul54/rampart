import type { Context } from "hono";
import { proxy } from "hono/proxy";
import type { AppEnv } from "./context.ts";
import { logServerError, REQUEST_ID_HEADER } from "./server-errors.ts";
import type { ChildState } from "./supervisor.ts";

/** Seconds: the UI server is usually up within one or two. */
const RETRY_AFTER = "2";

/**
 * Hono owns the public port; every non-API path is forwarded to the internal
 * Next.js server (CLAUDE.md rule 8). Forwarded headers are set by us, never
 * passed through from the client.
 *
 * While the UI server this process supervises starts or restarts, its pages
 * answer 503 with Retry-After. That's expected, so it isn't logged as a 500:
 * the supervisor writes down each exit and start itself.
 */
export function proxyToNext(nextInternalUrl: string, ui?: { state: () => ChildState } | null) {
  return async (c: Context<AppEnv>) => {
    // fetch() can't proxy protocol upgrades. The only UI WebSocket is Next's
    // dev hot-reload socket: in development, use the Next port (3001) directly.
    if (c.req.header("upgrade")) {
      return c.text("WebSocket upgrades are not proxied to the UI server", 501);
    }

    const incoming = new URL(c.req.url);
    const target = new URL(incoming.pathname + incoming.search, nextInternalUrl);
    // Aborted by the server when the client goes away; it also cancels the upstream fetch.
    const clientGone = c.req.raw.signal;
    let res: Response;
    try {
      res = await proxy(target, {
        ...c.req,
        // Pass Next's redirects to the browser: following them here would serve
        // the target page under the old URL.
        redirect: "manual",
        headers: {
          ...c.req.header(),
          "x-forwarded-for": c.get("clientIp") ?? undefined,
          "x-forwarded-host": c.req.header("host"),
          "x-forwarded-proto": incoming.protocol.replace(":", ""),
          // The UI server logs its own errors with it, next to our entry.
          [REQUEST_ID_HEADER]: c.get("requestId"),
        },
      });
    } catch (error) {
      // Gone before Next answered: nobody to answer, nothing to report.
      if (clientGone.aborted) return new Response(null, { status: 499 });
      if (ui && ui.state() !== "up") return c.text("Rampart is starting. Try again in a few seconds.", 503, { "retry-after": RETRY_AFTER });
      throw error;
    }
    if (res.status === 500) logServerError(c, null, { note: "the UI server answered it: its own entry ([web]) has the same request id" });
    return res.body ? new Response(quietOnDisconnect(res.body, clientGone, (error) => logServerError(c, error, { what: "response cut short" })), res) : res;
  };
}

/**
 * Pass the upstream body through, but when the client disconnects mid-response
 * (navigating away while a page streams) end quietly instead of letting the
 * server log the aborted upstream read as an error. Upstream failures while the
 * client is still there are passed on, so they are still reported.
 */
function quietOnDisconnect(
  body: ReadableStream<Uint8Array>,
  clientGone: AbortSignal,
  onFailure: (error: unknown) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        if (clientGone.aborted) {
          controller.close();
          return;
        }
        onFailure(error);
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => {});
    },
  });
}
