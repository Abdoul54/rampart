/** Docker multiplexed stream frame: [type, 0, 0, 0, size BE] + payload. */
export function frame(stream: "stdout" | "stderr", text: string | Buffer): Buffer {
  const payload = Buffer.isBuffer(text) ? text : Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = stream === "stderr" ? 2 : 1;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

/** Poll until `predicate` is true (sockets deliver asynchronously). */
export async function waitFor(predicate: () => boolean, timeoutMs = 3_000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
