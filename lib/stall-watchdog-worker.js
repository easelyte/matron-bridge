// The worker half of lib/stall-watchdog.js: watches the main thread's
// heartbeat counter and kills the process when it stops moving. Kept tiny,
// with no imports beyond Node's own and the pure check, so it starts fast
// and never needs much heap.
import fs from 'node:fs';
import { workerData } from 'node:worker_threads';
import { stallCheck } from './stall-watchdog.js';

const { counter, stallMs, checkMs } = workerData;
// Longest wait for the log line before the kill goes ahead without it.
const KILL_AFTER_LINE_MS = 500;
let state = null;

setInterval(() => {
  const result = stallCheck(state, { beat: Atomics.load(counter, 0), now: Date.now(), checkMs, stallMs, pausedUntil: Atomics.load(counter, 1) * 1000 });
  state = result.state;
  if (!result.kill) return;
  // The kill matters more than the line. fs.write, not console (the main
  // thread owns console and is stuck) and not writeSync (a full, undrained
  // stderr pipe would block this thread and the kill with it): the write
  // runs on the thread pool, and the timer kills the bridge whether or not
  // it ever finishes.
  const kill = () => process.kill(process.pid, 'SIGKILL');
  setTimeout(kill, KILL_AFTER_LINE_MS);
  try {
    fs.write(2, `${new Date().toISOString()} [stall-watchdog] the main thread has run no JavaScript for ${Math.round(result.stalledMs / 1000)}s (heap exhausted or a call that never returned): killing the bridge so its supervisor restarts it\n`, kill);
  } catch { kill(); }
}, checkMs);
