import type { LogLine } from "@bulkhead/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { frame } from "../../test/docker-frames.ts";
import { createLogParser, MAX_LINE_BYTES } from "./demux.ts";
import { LogSender } from "./sender.ts";

function parse(chunks: Buffer[], opts = { tty: false, timestamps: false }) {
  const lines: LogLine[] = [];
  const parser = createLogParser(opts, (l) => lines.push(l));
  for (const c of chunks) parser.push(c);
  parser.end();
  return lines;
}

/** Split a buffer into chunks at the given offsets. */
const split = (buf: Buffer, ...at: number[]) => [0, ...at].map((start, i) => buf.subarray(start, at[i] ?? buf.length));

describe("demultiplexing Docker log streams", () => {
  it("tags lines by stream", () => {
    const lines = parse([frame("stdout", "hello\nworld\n"), frame("stderr", "oops\n")]);
    expect(lines).toEqual([
      { stream: "stdout", line: "hello" },
      { stream: "stdout", line: "world" },
      { stream: "stderr", line: "oops" },
    ]);
  });

  it("handles headers and payloads split across chunks", () => {
    const all = Buffer.concat([frame("stdout", "first line\n"), frame("stderr", "second\n")]);
    // Split inside the first header, inside the first payload, and inside the second header.
    expect(parse(split(all, 3, 12, 21))).toEqual([
      { stream: "stdout", line: "first line" },
      { stream: "stderr", line: "second" },
    ]);
  });

  it("joins a line spread over several frames, per stream", () => {
    const lines = parse([frame("stdout", "par"), frame("stderr", "err\n"), frame("stdout", "tial\n")]);
    expect(lines).toEqual([
      { stream: "stderr", line: "err" },
      { stream: "stdout", line: "partial" },
    ]);
  });

  it("decodes multi-byte UTF-8 split across frames", () => {
    const bytes = Buffer.from("héllo ✓\n");
    const lines = parse([frame("stdout", bytes.subarray(0, 2)), frame("stdout", bytes.subarray(2))]);
    expect(lines).toEqual([{ stream: "stdout", line: "héllo ✓" }]);
  });

  it("peels off timestamps and strips \\r", () => {
    const lines = parse([frame("stdout", "2026-12-02T10:00:00.123456789Z started\r\n")], { tty: false, timestamps: true });
    expect(lines).toEqual([{ stream: "stdout", ts: "2026-12-02T10:00:00.123456789Z", line: "started" }]);
  });

  it("reads TTY containers as one raw stream", () => {
    expect(parse([Buffer.from("a\nb\n")], { tty: true, timestamps: false })).toEqual([
      { stream: "stdout", line: "a" },
      { stream: "stdout", line: "b" },
    ]);
  });

  it("caps very long lines and flushes a trailing partial line", () => {
    const lines = parse([frame("stdout", `${"x".repeat(MAX_LINE_BYTES + 500)}\ntail-without-newline`)]);
    expect(lines[0]?.line).toHaveLength(MAX_LINE_BYTES);
    expect(lines[0]?.truncated).toBe(true);
    expect(lines[1]).toEqual({ stream: "stdout", line: "tail-without-newline" });
  });
});

describe("LogSender backpressure", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const line = (n: number): LogLine => ({ stream: "stdout", line: `line ${n}` });

  it("drops lines while the client is behind and reports them once it catches up", () => {
    vi.useFakeTimers();
    let buffered = 0;
    const sent: any[] = [];
    const sender = new LogSender({ send: (d) => sent.push(JSON.parse(d)), bufferedAmount: () => buffered }, { highWaterMark: 1000, batchMs: 50 });

    sender.push(line(1));
    vi.advanceTimersByTime(50);
    expect(sent).toEqual([{ type: "lines", lines: [line(1)] }]);

    buffered = 5000; // client stalls
    for (let i = 2; i <= 101; i++) sender.push(line(i));
    vi.advanceTimersByTime(500);
    expect(sent).toHaveLength(1); // nothing sent, nothing buffered server-side
    expect(sender.skipped).toBe(100);

    buffered = 0; // client catches up
    sender.push(line(102));
    vi.advanceTimersByTime(50);
    expect(sent.slice(1)).toEqual([
      { type: "skipped", count: 100 },
      { type: "lines", lines: [line(102)] },
    ]);
  });

  it("reports skipped lines even if no new line arrives", () => {
    vi.useFakeTimers();
    let buffered = 5000;
    const sent: any[] = [];
    const sender = new LogSender({ send: (d) => sent.push(JSON.parse(d)), bufferedAmount: () => buffered }, { highWaterMark: 1000, batchMs: 50 });
    sender.push(line(1));
    vi.advanceTimersByTime(50);
    buffered = 0;
    vi.advanceTimersByTime(50);
    expect(sent).toEqual([{ type: "skipped", count: 1 }]);
  });

  it("batches lines", () => {
    vi.useFakeTimers();
    const sent: any[] = [];
    const sender = new LogSender({ send: (d) => sent.push(JSON.parse(d)), bufferedAmount: () => 0 }, { maxBatch: 3, batchMs: 50 });
    for (let i = 1; i <= 7; i++) sender.push(line(i));
    vi.advanceTimersByTime(50);
    expect(sent.map((m) => m.lines.length)).toEqual([3, 3, 1]);
  });
});
