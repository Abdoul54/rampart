import type { Duplex } from "node:stream";
import { createWebSocketStream, type WebSocket } from "ws";

/** WebSocket close codes the tunnel uses. */
export const TUNNEL_CLOSE = {
  /** A text frame: the tunnel only carries binary HTTP/2. */
  unsupportedData: 1003,
  /** A message over the size cap (ws closes with this itself when maxPayload is hit). */
  tooBig: 1009,
} as const;

/**
 * The byte stream HTTP/2 runs on: binary WebSocket messages, each at most
 * `maxMessageBytes` (larger writes are split, so the peer's cap is never hit
 * by this side). A text message, or a binary one over the cap, ends the
 * connection. Set the same cap as the WebSocket's `maxPayload` where it is
 * created; this check is the second line.
 */
export function webSocketDuplex(ws: WebSocket, opts: { maxMessageBytes: number }): Duplex {
  const max = opts.maxMessageBytes;
  let duplex: Duplex | undefined;
  // Registered before createWebSocketStream's own listener, so it runs first.
  ws.on("message", (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
    const size = Array.isArray(data) ? data.reduce((n, b) => n + b.length, 0) : data.byteLength;
    if (!isBinary) {
      ws.close(TUNNEL_CLOSE.unsupportedData, "binary frames only");
      duplex?.destroy(new Error("The peer sent a text frame"));
    } else if (size > max) {
      ws.close(TUNNEL_CLOSE.tooBig, "message too big");
      duplex?.destroy(new Error("The peer sent a message over the size cap"));
    }
  });
  duplex = createWebSocketStream(ws);
  const write = duplex._write.bind(duplex);
  duplex._write = (chunk: Buffer, encoding: BufferEncoding, callback: (error?: Error | null) => void) => {
    if (chunk.length <= max) return write(chunk, encoding, callback);
    let offset = 0;
    const next = (error?: Error | null): void => {
      if (error || offset >= chunk.length) return callback(error);
      const piece = chunk.subarray(offset, offset + max);
      offset += piece.length;
      write(piece, encoding, next);
    };
    next();
  };
  // A WebSocket paused for backpressure (a large export arriving faster than
  // it is read) doesn't emit "close" until resumed, and destroying the stream
  // waits for that "close": resume first, or the tunnel never finishes closing.
  const destroy = duplex._destroy.bind(duplex);
  duplex._destroy = (error: Error | null, callback: (error?: Error | null) => void) => {
    if (ws.isPaused) ws.resume();
    destroy(error, callback);
  };
  // When the WebSocket is gone, so is the stream: HTTP/2 over a non-socket
  // stream doesn't always finish closing on its own once the far end has
  // ended (both ends closing at once), so nothing would report it closed.
  // A tick first, so the last bytes already received are delivered.
  ws.once("close", () => setImmediate(() => duplex?.destroy()));
  // Errors surface through HTTP/2 (session errors) and the WebSocket's close.
  duplex.on("error", () => {});
  return duplex;
}
