// Worker for the concurrency test: its own SQLite connection, appending rows
// to the same database file as the other workers. Run by Node directly (type
// stripping), so keep it to erasable TypeScript.
import { parentPort, workerData } from "node:worker_threads";
import { appendAuditRow, createDb } from "@bulkhead/db";

const { path, rows, worker, barrier } = workerData as {
  path: string;
  rows: number;
  worker: number;
  /** Int32Array over a SharedArrayBuffer: [ready count, total workers]. */
  barrier: Int32Array;
};
const db = createDb(path);

// Start barrier: every worker opens its connection, then all write at once
// (otherwise a fast worker can finish before the others start).
if (Atomics.add(barrier, 0, 1) + 1 === barrier[1]) Atomics.notify(barrier, 0);
while (Atomics.load(barrier, 0) < (barrier[1] ?? 0)) Atomics.wait(barrier, 0, Atomics.load(barrier, 0), 50);
// SQLite gives the write lock to whoever asks first, and a writer that loops
// without pausing re-takes it before waiters wake from their busy backoff, so
// writes come out in per-worker bursts. Real API writes are spaced out by
// request handling; a 1 ms pause per append models that and makes writers
// genuinely interleave.
const pause = new Int32Array(new SharedArrayBuffer(4));
for (let i = 0; i < rows; i++) {
  if (i > 0) Atomics.wait(pause, 0, 0, 1);
  appendAuditRow(db, {
    action: "test.concurrent",
    userId: null,
    targetType: null,
    targetRef: null,
    envId: null,
    ip: null,
    metadata: { worker, i, status: 200 },
  });
}
db.$client.close();
parentPort?.postMessage("done");
