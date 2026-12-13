/**
 * Caps on one tunnel. The agent enforces them on what Rampart sends; Rampart
 * enforces the stream cap on its side too, so a request at the cap fails at
 * once instead of queueing behind long-lived streams (events, followed logs).
 */
export interface TunnelLimits {
  /** Open Docker requests at once (HTTP/2 SETTINGS_MAX_CONCURRENT_STREAMS). */
  maxStreams: number;
  /** Requests per second, sustained. */
  ratePerSecond: number;
  /** Requests allowed in a burst above the sustained rate. */
  rateBurst: number;
  /** Largest request body relayed (container create, exec create…). */
  maxRequestBodyBytes: number;
  /** Largest header block (HTTP/2 SETTINGS_MAX_HEADER_LIST_SIZE). */
  maxHeaderListBytes: number;
  /** Largest WebSocket message either side accepts. */
  maxMessageBytes: number;
}

export const DEFAULT_LIMITS: TunnelLimits = {
  maxStreams: 128,
  ratePerSecond: 100,
  rateBurst: 400,
  maxRequestBodyBytes: 8 * 1024 * 1024,
  maxHeaderListBytes: 64 * 1024,
  // HTTP/2 frames are at most 16 KiB of payload plus a 9-byte header; the
  // writer splits anything larger (wire.ts), so this is never hit by a peer
  // that follows the protocol.
  maxMessageBytes: 64 * 1024,
};

/** Token bucket: `take()` is false when the request would exceed the rate. */
export class TokenBucket {
  readonly #rate: number;
  readonly #burst: number;
  readonly #now: () => number;
  #tokens: number;
  #last: number;

  constructor(opts: { ratePerSecond: number; burst: number; now?: () => number }) {
    this.#rate = opts.ratePerSecond;
    this.#burst = opts.burst;
    this.#now = opts.now ?? (() => performance.now());
    this.#tokens = opts.burst;
    this.#last = this.#now();
  }

  take(): boolean {
    const now = this.#now();
    this.#tokens = Math.min(this.#burst, this.#tokens + ((now - this.#last) / 1000) * this.#rate);
    this.#last = now;
    if (this.#tokens < 1) return false;
    this.#tokens -= 1;
    return true;
  }
}

/**
 * Reconnect delay: exponential from `baseMs` to `maxMs`, with full jitter
 * (a random delay up to the exponential value, never below `baseMs`), so
 * agents cut off together don't come back together.
 */
export function backoffDelay(attempt: number, opts: { baseMs?: number; maxMs?: number; random?: () => number } = {}): number {
  const base = opts.baseMs ?? 1_000;
  const max = opts.maxMs ?? 60_000;
  const random = opts.random ?? Math.random;
  const ceiling = Math.min(max, base * 2 ** Math.max(0, Math.min(attempt, 30)));
  return Math.round(base + random() * (ceiling - base));
}
