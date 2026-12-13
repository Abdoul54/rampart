import type { Http2Session } from "node:http2";

export interface HeartbeatOptions {
  /** Time between pings. */
  intervalMs?: number;
  /** A ping not acknowledged within this ends the session. */
  timeoutMs?: number;
  /** The link is dead: called once, after the session was destroyed. */
  onDead: (reason: string) => void;
  /** Each acknowledged ping's round trip. */
  onRtt?: (ms: number) => void;
}

export const HEARTBEAT_INTERVAL_MS = 15_000;
export const HEARTBEAT_TIMEOUT_MS = 10_000;

/**
 * HTTP/2 PINGs on a session. Both sides run one: Rampart to mark the
 * environment offline, the agent to reconnect. Returns a stop function.
 */
export function startHeartbeat(session: Http2Session, opts: HeartbeatOptions): () => void {
  const interval = opts.intervalMs ?? HEARTBEAT_INTERVAL_MS;
  const timeout = opts.timeoutMs ?? HEARTBEAT_TIMEOUT_MS;
  let stopped = false;
  let deadline: NodeJS.Timeout | undefined;

  const die = (reason: string) => {
    if (stopped) return;
    stop();
    session.destroy();
    opts.onDead(reason);
  };

  let waiting = false;
  const beat = () => {
    // One ping at a time, timed from when it was sent: a new ping must not
    // push back the deadline of one still unanswered.
    if (stopped || waiting || session.destroyed || session.closed) return;
    waiting = true;
    deadline = setTimeout(() => die(`no answer to a ping within ${timeout} ms`), timeout);
    deadline.unref?.();
    const sent = session.ping((error, duration) => {
      waiting = false;
      clearTimeout(deadline);
      // Cancelled because the session is closing: that closure reports itself.
      if (error && (session.destroyed || session.closed)) return;
      if (error) return die(`ping failed: ${error.message}`);
      opts.onRtt?.(Math.round(duration));
    });
    if (!sent) die("ping refused: too many unacknowledged pings");
  };

  const timer = setInterval(beat, interval);
  timer.unref?.();

  function stop() {
    stopped = true;
    clearInterval(timer);
    clearTimeout(deadline);
  }
  session.once("close", stop);
  return stop;
}
