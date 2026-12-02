import type { LogLine, LogServerMessage } from "@bulkhead/shared";

export interface BackpressureSocket {
  send(data: string): void;
  /** Bytes queued for the client but not yet written to the network. */
  bufferedAmount(): number;
}

export const LOG_HIGH_WATER_MARK = 1024 * 1024;

/**
 * Batches log lines to the client. If the client falls behind (more than
 * `highWaterMark` bytes queued), new lines are dropped and counted instead of
 * buffered; once it catches up it receives { type: "skipped", count }. Server
 * memory stays bounded however slow the client is.
 */
export class LogSender {
  readonly #socket: BackpressureSocket;
  readonly #highWaterMark: number;
  readonly #batchMs: number;
  readonly #maxBatch: number;
  #pending: LogLine[] = [];
  #skipped = 0;
  #timer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(socket: BackpressureSocket, opts: { highWaterMark?: number; batchMs?: number; maxBatch?: number } = {}) {
    this.#socket = socket;
    this.#highWaterMark = opts.highWaterMark ?? LOG_HIGH_WATER_MARK;
    this.#batchMs = opts.batchMs ?? 50;
    this.#maxBatch = opts.maxBatch ?? 500;
  }

  get skipped(): number {
    return this.#skipped;
  }

  push(line: LogLine): void {
    if (this.#closed) return;
    if (this.#socket.bufferedAmount() > this.#highWaterMark) {
      this.#skipped += 1;
      this.#schedule();
      return;
    }
    this.#pending.push(line);
    if (this.#pending.length >= this.#maxBatch) this.flush();
    else this.#schedule();
  }

  flush(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#closed) return;
    if (this.#socket.bufferedAmount() > this.#highWaterMark) {
      // Still behind: drop what's pending too, and check again later.
      this.#skipped += this.#pending.length;
      this.#pending = [];
      if (this.#skipped > 0) this.#schedule();
      return;
    }
    if (this.#skipped > 0) {
      this.#send({ type: "skipped", count: this.#skipped });
      this.#skipped = 0;
    }
    if (this.#pending.length > 0) {
      this.#send({ type: "lines", lines: this.#pending });
      this.#pending = [];
    }
  }

  end(): void {
    this.flush();
    this.#send({ type: "end" });
    this.close();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
  }

  #schedule(): void {
    if (!this.#timer) this.#timer = setTimeout(() => this.flush(), this.#batchMs);
  }

  #send(message: LogServerMessage): void {
    this.#socket.send(JSON.stringify(message));
  }
}
