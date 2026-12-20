// The worker half of lib/stall-watchdog.js: watches the main thread's
// heartbeat counter and kills the process when it stops moving. Kept tiny,
// with no imports beyond Node's own and the pure check, so it starts fast
// and never needs much heap. It never touches the inspector: the stack of a
// stuck main thread comes from a separate worker (stall-stack-worker.js)
// over `stackPort`, so a stack too big for that worker's heap can only cost
// the log line, never this worker's kill timers.
import fs from 'node:fs';
import { workerData } from 'node:worker_threads';
import { stallCheck } from './stall-watchdog.js';

const { counter, stallMs, checkMs, stackWaitMs, stackPort } = workerData;
// Longest wait for the log line before the kill goes ahead without it.
const KILL_AFTER_LINE_MS = 500;
let state = null;
let killing = false;

const kill = () => process.kill(process.pid, 'SIGKILL');

setInterval(() => {
  if (killing) return;
  const result = stallCheck(state, { beat: Atomics.load(counter, 0), now: Date.now(), checkMs, stallMs, pausedUntil: Atomics.load(counter, 1) * 1000 });
  state = result.state;
  if (!result.kill) return;
  killing = true;
  const stalledS = Math.round(result.stalledMs / 1000);
  // The kill matters more than the line, so its timer is armed first.
  // fs.write, not console (the main thread owns console and is stuck) and
  // not writeSync (a full, undrained stderr pipe would block this thread and
  // the kill with it): the write runs on the thread pool, and the timer
  // kills the bridge whether or not it ever finishes.
  setTimeout(kill, stackWaitMs + KILL_AFTER_LINE_MS);
  let said = false;
  const say = (stack) => {
    if (said) return;
    said = true;
    setTimeout(kill, KILL_AFTER_LINE_MS);
    const where = stack ? `; main thread stack: ${stack}` : '; main thread stack: not available';
    try {
      fs.write(2, `${new Date().toISOString()} [stall-watchdog] the main thread has run no JavaScript for ${stalledS}s (heap exhausted or a call that never returned): killing the bridge so its supervisor restarts it${where}\n`, kill);
    } catch { kill(); }
  };
  setTimeout(() => say(''), stackWaitMs);
  if (!stackPort) return;
  try {
    stackPort.once('message', (line) => say(typeof line === 'string' ? line : ''));
    stackPort.postMessage('stack');
  } catch { say(''); }
}, checkMs);
