import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { OutboundBlockedError, type OutboundGuard, type ResolvedAddress } from "./guard.ts";

export const MAX_REDIRECTS = 3;
export const MAX_RESPONSE_BYTES = 64 * 1024;
export const DEFAULT_TIMEOUT_MS = 10_000;

export interface OutboundRequest {
  url: string;
  method?: "GET" | "POST" | "PUT";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Headers dropped when a redirect goes to another origin (credentials). */
  sensitiveHeaders?: string[];
}

export interface OutboundResponse {
  status: number;
  headers: IncomingHttpHeaders;
  /** At most MAX_RESPONSE_BYTES, as text. */
  body: string;
}

/** A request that failed before an HTTP answer, or was refused. `retryable`: worth another attempt later. */
export class OutboundError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "OutboundError";
    this.retryable = retryable;
  }
}

const RETRYABLE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "ENOTFOUND", "EPIPE", "UND_ERR_SOCKET", "ABORT_ERR"]);

/**
 * One HTTP request through the guard. Each hop resolves its host through the
 * guard and connects only to the addresses it approved. Redirects: 307/308
 * are followed (at most 3, each one checked again, never from https to
 * http, credentials dropped across origins); 301/302/303 would turn the POST
 * into a GET, so they fail with where they pointed.
 */
export async function guardedRequest(guard: OutboundGuard, req: OutboundRequest): Promise<OutboundResponse> {
  const signal = AbortSignal.any([AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS), ...(req.signal ? [req.signal] : [])]);
  let url = parseUrl(req.url);
  let headers = { ...req.headers };
  for (let hop = 0; ; hop++) {
    const res = await once(guard, url, req, headers, signal);
    if (res.status < 300 || res.status >= 400 || !res.headers.location) return res;
    const next = parseUrl(new URL(res.headers.location, url).toString(), "The redirect target");
    if (res.status !== 307 && res.status !== 308) {
      throw new OutboundError(`Redirected (${res.status}) to ${next.origin}: update the URL`, false);
    }
    if (hop >= MAX_REDIRECTS) throw new OutboundError(`Too many redirects (more than ${MAX_REDIRECTS})`, false);
    if (url.protocol === "https:" && next.protocol === "http:") throw new OutboundError(`Refused a redirect from https to http (${next.origin})`, false);
    if (next.origin !== url.origin) {
      const drop = new Set((req.sensitiveHeaders ?? []).map((h) => h.toLowerCase()));
      headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !drop.has(k.toLowerCase())));
    }
    url = next;
  }
}

function parseUrl(raw: string, what = "The URL"): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OutboundError(`${what} isn't valid`, false);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new OutboundError(`${what} must be http or https`, false);
  if (url.username || url.password) throw new OutboundError(`${what} must not contain credentials`, false);
  return url;
}

async function once(guard: OutboundGuard, url: URL, req: OutboundRequest, headers: Record<string, string>, signal: AbortSignal): Promise<OutboundResponse> {
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  let addresses: ResolvedAddress[];
  try {
    addresses = await guard.resolve(url.hostname, port);
  } catch (error) {
    if (error instanceof OutboundBlockedError) throw new OutboundError(error.message, false);
    const code = (error as NodeJS.ErrnoException).code;
    throw new OutboundError(`Couldn't resolve ${url.hostname}${code ? ` (${code})` : ""}`, true);
  }
  // Connect only to what the guard approved: no second DNS lookup.
  const lookup: LookupFunction = (_host, options, callback) => {
    const cb = callback as (err: Error | null, address: string | { address: string; family: number }[], family?: number) => void;
    const usable = addresses.filter((a) => !options.family || options.family === a.family);
    if (!usable.length) return cb(Object.assign(new Error("No approved address"), { code: "ENOTFOUND" }), "", 0);
    if (options.all) cb(null, usable.map((a) => ({ address: a.address, family: a.family })));
    else cb(null, usable[0]?.address ?? "", usable[0]?.family ?? 4);
  };
  const body = req.body ?? null;
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<OutboundResponse>((resolve, reject) => {
    const r = send(
      url,
      {
        method: req.method ?? "POST",
        headers: { "user-agent": "Rampart", ...headers, ...(body !== null ? { "content-length": String(Buffer.byteLength(body)) } : {}) },
        lookup,
        signal,
        // No pooling: every request is checked and connected on its own.
        agent: false,
        ...(url.protocol === "https:" ? { minVersion: "TLSv1.2" as const } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          if (size >= MAX_RESPONSE_BYTES) return;
          chunks.push(chunk);
          size += chunk.length;
          if (size >= MAX_RESPONSE_BYTES) res.destroy();
        });
        const done = () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).subarray(0, MAX_RESPONSE_BYTES).toString("utf8") });
        res.on("end", done);
        res.on("close", done);
        res.on("error", () => done());
      },
    );
    r.on("error", (error: NodeJS.ErrnoException) => {
      if (signal.aborted) {
        const timedOut = !req.signal?.aborted;
        reject(new OutboundError(timedOut ? `Timed out after ${Math.round((req.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)} s` : "Cancelled", timedOut));
        return;
      }
      const code = error.code ?? "";
      const tls = code.startsWith("ERR_TLS") || code.includes("CERT") || code === "DEPTH_ZERO_SELF_SIGNED_CERT" || code === "SELF_SIGNED_CERT_IN_CHAIN";
      reject(new OutboundError(tls ? `TLS: ${error.message}` : `${code || "Request failed"}: ${error.message}`, RETRYABLE_CODES.has(code)));
    });
    if (body !== null) r.write(body);
    r.end();
  });
}
