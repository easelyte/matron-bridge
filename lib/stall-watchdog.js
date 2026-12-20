// Kill a bridge whose JavaScript has stopped running, so its supervisor
// starts a fresh one.
//
// The heap guard (lib/heap-guard.js) restarts a bridge that is running low on
// heap, but it is JavaScript on the main thread too: when the main thread is
// stuck (V8 collecting garbage back to back at the heap limit, or a
// synchronous call that never returns), no timer of its own fires and
// nothing in it can act. A bridge once sat like that for an hour, logging
// nothing and dropping every journal call, before the heap finally ran out.
//
// So the main thread bumps a shared counter every BEAT_MS, and a worker
// thread, which has its own heap and its own event loop and so keeps running
// while the main thread is stuck, checks the counter every CHECK_MS. When the
// counter has not moved for STALL_MS, the worker logs where the main thread
// is stuck, writes one line to stderr and kills the whole process with
// SIGKILL (a stuck main thread cannot run a SIGTERM handler). systemd's Restart=always, launchd's KeepAlive and the
// Windows task's restart-on-failure all start the bridge again; interrupted
// chats get their carry-on cards at boot, as after any crash.
//
// Where it is stuck: a second worker (lib/stall-stack-worker.js), asked
// over a message channel, attaches the inspector to the main thread and
// pauses it. V8 takes the pause at its next interrupt check, which a
// loop of JavaScript, even one collecting garbage near the heap limit,
// reaches within milliseconds. The line then names the functions on the
// main thread's stack (names and file:line only, never values), which is
// what finding the cause of a wedge needs. A main thread stuck in a native
// call never takes the pause; the kill goes ahead after STACK_WAIT_MS
// without it. The stack comes from its own worker because V8 sends the
// whole stack, however deep, before anything can trim it: a stack too big
// for that worker's heap kills only that worker, never the watchdog's
// timers.
//
// A sleeping machine freezes both threads. On waking, the worker's first
// check comes long after its previous one; a gap that large resets the count
// instead of looking like a stall, so a laptop lid never kills the bridge.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, MessageChannel } from 'node:worker_threads';

export const DEFAULT_STALL_MS = 120_000;
export const DEFAULT_CHECK_MS = 5_000;
export const DEFAULT_BEAT_MS = 1_000;
// A check that comes this many intervals late means the worker itself did
// not run (the machine slept, or the whole box was frozen): start counting
// again rather than blame the main thread.
export const SLEEP_GAP_FACTOR = 3;
// How long a stall may wait for the main thread's stack before the kill
// goes ahead without it.
export const STACK_WAIT_MS = 5_000;
// Frames named in the stall line; the innermost ones say where it is stuck.
export const STACK_FRAMES = 25;
// The stack worker's heap. A stack of 6,000 frames fits; a deeper one may
// not, and then only the log line is lost.
export const STACK_WORKER_LIMITS = { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 4 };

// The bridge's own folder, so the stall line names its files as lib/x.js.
const BRIDGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// One line naming the frames of a Debugger.paused event's callFrames,
// innermost first: function name and file:line:column. Files under `root`
// are named relative to it, other files by their last two path parts, and
// Node's own (node:…) as they are. Pure, for the worker and the tests.
export function formatStack(callFrames, { root = BRIDGE_ROOT, max = STACK_FRAMES } = {}) {
  if (!Array.isArray(callFrames) || callFrames.length === 0) return '';
  const where = (url) => {
    if (typeof url !== 'string' || url === '') return '?';
    // ES modules report file: URLs; CommonJS scripts often a plain path.
    let file;
    if (url.startsWith('file:')) {
      try { file = fileURLToPath(url); } catch { return url; }
    } else if (path.isAbsolute(url)) {
      file = url;
    } else {
      return url;
    }
    const rel = path.relative(root, file);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
    return file.split(path.sep).slice(-2).join('/');
  };
  const frames = callFrames.slice(0, max).map((f) => {
    const name = f?.functionName || '(anonymous)';
    const line = Number(f?.location?.lineNumber) + 1;
    const col = Number(f?.location?.columnNumber) + 1;
    return `${name} (${where(f?.url)}:${Number.isFinite(line) ? line : '?'}:${Number.isFinite(col) ? col : '?'})`;
  });
  const more = callFrames.length > max ? ` <- … ${callFrames.length - max} more` : '';
  return frames.join(' <- ') + more;
}

// A whole number of milliseconds, 0 to turn the watchdog off; anything else
// gives the fallback. Below a minute is raised to a minute: the bridge has
// synchronous calls that can legitimately block for a while (a process
// listing on Windows may take 15 s), and none of them may look like a wedge.
export const MIN_STALL_MS = 60_000;
export function parseStallMs(raw, fallback = DEFAULT_STALL_MS) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) return fallback;
  const n = Number(s);
  if (n === 0) return 0;
  return Math.max(n, MIN_STALL_MS);
}

// The worker's per-check decision, pure. `state` is what the previous check
// returned (start from null). Returns the next state and whether to kill.
export function stallCheck(state, { beat, now, checkMs, stallMs, pausedUntil = 0 }) {
  if (!state || state.beat !== beat || now < pausedUntil) {
    return { state: { beat, since: now, lastCheckAt: now }, kill: false };
  }
  if (now - state.lastCheckAt > checkMs * SLEEP_GAP_FACTOR) {
    return { state: { beat, since: now, lastCheckAt: now }, kill: false };
  }
  const next = { ...state, lastCheckAt: now };
  return { state: next, kill: now - state.since >= stallMs, stalledMs: now - state.since };
}

// Starts the heartbeat and the worker. Returns { stop } (tests; the bridge
// keeps it for its lifetime), or null when turned off. Neither the heartbeat
// timer nor the worker keeps the process alive on its own.
export function startStallWatchdog({
  stallMs = DEFAULT_STALL_MS,
  checkMs = DEFAULT_CHECK_MS,
  beatMs = DEFAULT_BEAT_MS,
  stackWaitMs = STACK_WAIT_MS,
  stackLimits = STACK_WORKER_LIMITS,
  onError = () => {},
} = {}) {
  if (!(stallMs > 0)) return null;
  // [0] the heartbeat; [1] seconds since the epoch until which a stuck
  // main thread is expected (pause()).
  const counter = new Int32Array(new SharedArrayBuffer(8));
  const beatTimer = setInterval(() => { Atomics.add(counter, 0, 1); }, beatMs);
  if (typeof beatTimer.unref === 'function') beatTimer.unref();
  // The stack worker first: the watchdog runs without it if it cannot start.
  let stackWorker = null;
  let stackPort;
  try {
    const { port1, port2 } = new MessageChannel();
    stackWorker = new Worker(new URL('./stall-stack-worker.js', import.meta.url), {
      workerData: { port: port2 },
      transferList: [port2],
      execArgv: [],
      resourceLimits: stackLimits,
      stdout: false,
      stderr: false,
    });
    // Its death (out of heap on a deep stack) costs only the log line.
    stackWorker.on('error', () => {});
    stackWorker.unref();
    stackPort = port1;
  } catch {
    stackWorker = null;
    stackPort = null;
  }
  let worker;
  try {
    worker = new Worker(new URL('./stall-watchdog-worker.js', import.meta.url), {
      workerData: { counter, stallMs, checkMs, stackWaitMs, stackPort },
      transferList: stackPort ? [stackPort] : [],
      // Not the bridge's own Node flags: a flag that only makes sense for
      // the main script (--input-type, --inspect on a fixed port) would stop
      // the worker from starting, and a watchdog that never started looks
      // exactly like one that is watching.
      execArgv: [],
      // The worker holds a few numbers; a small heap keeps it from ever
      // competing with the main thread for memory.
      resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4 },
      stdout: false,
      stderr: false,
    });
  } catch (e) {
    clearInterval(beatTimer);
    void stackWorker?.terminate();
    onError(e);
    return null;
  }
  worker.on('error', (e) => { onError(e); });
  worker.unref();
  return {
    // For work that blocks the main thread on purpose, such as writing a
    // heap snapshot: no kill until `ms` from now.
    pause: (ms) => { Atomics.store(counter, 1, Math.ceil((Date.now() + ms) / 1000)); },
    resume: () => { Atomics.store(counter, 1, 0); },
    stop: async () => {
      clearInterval(beatTimer);
      await Promise.all([worker.terminate(), stackWorker?.terminate()]);
    },
  };
}
