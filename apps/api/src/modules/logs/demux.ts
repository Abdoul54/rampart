import type { LogLine, LogStream } from "@bulkhead/shared";

/** Lines longer than this are cut (and flagged) to bound memory per line. */
export const MAX_LINE_BYTES = 16 * 1024;

/**
 * Docker's multiplexed log/attach stream (containers without a TTY): frames of
 * [stream type (1 = stdout, 2 = stderr), 0, 0, 0, size (uint32 BE)] + payload.
 * Headers and payloads may be split across chunks in any way.
 */
export class DockerDemuxer {
  #buffer: Buffer = Buffer.alloc(0);
  readonly #onFrame: (stream: LogStream, payload: Buffer) => void;

  constructor(onFrame: (stream: LogStream, payload: Buffer) => void) {
    this.#onFrame = onFrame;
  }

  push(chunk: Buffer): void {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    while (this.#buffer.length >= 8) {
      const type = this.#buffer[0];
      const size = this.#buffer.readUInt32BE(4);
      if (this.#buffer.length < 8 + size) return;
      const payload = this.#buffer.subarray(8, 8 + size);
      this.#buffer = this.#buffer.subarray(8 + size);
      // 0 = stdin echo (never for logs); treat anything unknown as stdout.
      this.#onFrame(type === 2 ? "stderr" : "stdout", payload);
    }
  }
}

const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})) /;

/**
 * Splits one stream's bytes into lines. Bytes are kept until a full line is
 * available, so multi-byte UTF-8 characters split across chunks decode
 * correctly. Optionally peels off Docker's RFC 3339 timestamp prefix.
 */
export class LineSplitter {
  #partial: Buffer[] = [];
  #partialBytes = 0;
  #truncated = false;
  readonly #stream: LogStream;
  readonly #timestamps: boolean;
  readonly #emit: (line: LogLine) => void;

  constructor(stream: LogStream, opts: { timestamps: boolean }, emit: (line: LogLine) => void) {
    this.#stream = stream;
    this.#timestamps = opts.timestamps;
    this.#emit = emit;
  }

  push(chunk: Buffer): void {
    let start = 0;
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
      this.#append(chunk.subarray(start, i));
      this.#flushLine();
      start = i + 1;
    }
    if (start < chunk.length) this.#append(chunk.subarray(start));
  }

  /** Emit a trailing line without newline (end of stream). */
  end(): void {
    if (this.#partialBytes > 0 || this.#truncated) this.#flushLine();
  }

  #append(bytes: Buffer): void {
    const room = MAX_LINE_BYTES - this.#partialBytes;
    if (bytes.length > room) {
      if (room > 0) this.#partial.push(bytes.subarray(0, room));
      this.#partialBytes = MAX_LINE_BYTES;
      this.#truncated = true;
      return;
    }
    if (bytes.length) {
      this.#partial.push(bytes);
      this.#partialBytes += bytes.length;
    }
  }

  #flushLine(): void {
    let text = Buffer.concat(this.#partial).toString("utf8");
    if (text.endsWith("\r")) text = text.slice(0, -1);
    const line: LogLine = { stream: this.#stream, line: text };
    if (this.#timestamps) {
      const m = TIMESTAMP.exec(text);
      if (m) {
        line.ts = m[1];
        line.line = text.slice(m[0].length);
      }
    }
    if (this.#truncated) line.truncated = true;
    this.#partial = [];
    this.#partialBytes = 0;
    this.#truncated = false;
    this.#emit(line);
  }
}

/** Turn a Docker log stream (multiplexed or TTY) into tagged lines. */
export function createLogParser(opts: { tty: boolean; timestamps: boolean }, emit: (line: LogLine) => void) {
  const stdout = new LineSplitter("stdout", opts, emit);
  const stderr = new LineSplitter("stderr", opts, emit);
  const demux = new DockerDemuxer((stream, payload) => (stream === "stderr" ? stderr : stdout).push(payload));
  return {
    push: (chunk: Buffer) => (opts.tty ? stdout.push(chunk) : demux.push(chunk)),
    end: () => {
      stdout.end();
      stderr.end();
    },
  };
}
