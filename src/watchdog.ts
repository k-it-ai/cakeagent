// Hang detection. A worker thread watches a counter the main thread bumps
// every few seconds; if the main event loop stops (an endless loop, a
// blocking call), the counter stops too and the worker kills the process.
// systemd (Restart=always) then starts it again.
//
// Done in-process because Node cannot send to systemd's notify socket (a
// unix datagram socket) without a native module or a helper binary.

import { Worker } from 'node:worker_threads';

const WORKER = `
import { workerData } from 'node:worker_threads';
import { writeSync } from 'node:fs';
const beat = new Int32Array(workerData.buf);
let last = -1, since = Date.now();
setInterval(() => {
  const b = Atomics.load(beat, 0);
  if (b !== last) { last = b; since = Date.now(); return; }
  if (Date.now() - since > workerData.limitMs) {
    // The main thread is stuck, so log straight to fd 2.
    try { writeSync(2, JSON.stringify({ level: 'error', context: 'watchdog', msg: 'Main loop stalled; restarting', stalledMs: Date.now() - since }) + '\\n'); } catch {}
    process.kill(process.pid, 'SIGKILL');
  }
}, workerData.checkMs);
`;

/** Start the watchdog. Returns a function that stops it (for a clean shutdown). */
export function startWatchdog(limitMs = 60_000, beatMs = 5_000): () => void {
  const beat = new Int32Array(new SharedArrayBuffer(4));
  const timer = setInterval(() => Atomics.add(beat, 0, 1), beatMs);
  timer.unref();
  // A data: URL is always loaded as an ES module, whatever loader is active.
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(WORKER)}`), { workerData: { buf: beat.buffer, limitMs, checkMs: beatMs } });
  worker.unref();
  return () => {
    clearInterval(timer);
    void worker.terminate();
  };
}
