/**
 * Paces requests to one Docker endpoint: at most `inFlight` at once, and a
 * token bucket (`perSecond` sustained, `burst` above it). Callers wait their
 * turn, in order, instead of being refused.
 *
 * Used for agent environments, whose tunnel refuses requests past its own
 * rate (packages/tunnel limits: 100/s, burst 400): a posture evaluation of a
 * host with hundreds of containers would otherwise drain that burst in under
 * a second and see 429s, and leave no room for anyone else.
 */
export interface PacerOptions {
  inFlight: number;
  perSecond: number;
  burst: number;
}

/** Half the tunnel's sustained rate and a quarter of its burst: room for the UI and the scanner. */
export const AGENT_PACE: PacerOptions = { inFlight: 8, perSecond: 50, burst: 100 };

export class RequestPacer {
  readonly #opts: PacerOptions;
  readonly #now: () => number;
  readonly #waiting: (() => void)[] = [];
  #tokens: number;
  #refilledAt: number;
  #active = 0;
  #timer: NodeJS.Timeout | null = null;

  constructor(opts: PacerOptions, now: () => number = () => performance.now()) {
    this.#opts = opts;
    this.#now = now;
    this.#tokens = opts.burst;
    this.#refilledAt = now();
  }

  get active(): number {
    return this.#active;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await new Promise<void>((resolve) => {
      this.#waiting.push(resolve);
      this.#pump();
    });
    try {
      return await fn();
    } finally {
      this.#active -= 1;
      this.#pump();
    }
  }

  #refill(): void {
    const now = this.#now();
    this.#tokens = Math.min(this.#opts.burst, this.#tokens + ((now - this.#refilledAt) / 1000) * this.#opts.perSecond);
    this.#refilledAt = now;
  }

  #pump(): void {
    this.#refill();
    while (this.#waiting.length > 0 && this.#active < this.#opts.inFlight && this.#tokens >= 1) {
      this.#tokens -= 1;
      this.#active += 1;
      this.#waiting.shift()?.();
    }
    // Out of tokens with callers waiting: come back when the next one is due.
    if (this.#waiting.length > 0 && this.#active < this.#opts.inFlight && this.#tokens < 1 && !this.#timer) {
      const wait = Math.ceil(((1 - this.#tokens) / this.#opts.perSecond) * 1000);
      this.#timer = setTimeout(() => {
        this.#timer = null;
        this.#pump();
      }, wait);
      this.#timer.unref();
    }
  }
}

/** dockerode methods that return a handle without sending a request. */
const HANDLES = new Set(["getContainer", "getImage", "getNetwork", "getVolume", "getExec"]);

/**
 * The same client, with every request going through `pacer`. Only for
 * request/response calls (list, inspect, top, info…): a stream (events,
 * followed logs) would hold its slot for as long as it stays open.
 */
export function pacedClient<T extends object>(client: T, pacer: RequestPacer): T {
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== "function") return value;
      const fn = value as (...args: unknown[]) => unknown;
      if (typeof prop === "string" && HANDLES.has(prop)) {
        return (...args: unknown[]) => pacedClient(fn.apply(target, args) as object, pacer);
      }
      return (...args: unknown[]) => pacer.run(async () => fn.apply(target, args));
    },
  });
}
