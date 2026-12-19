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
// counter has not moved for STALL_MS, the worker writes one line to stderr
// and kills the whole process with SIGKILL (a stuck main thread cannot run a
// SIGTERM handler). systemd's Restart=always, launchd's KeepAlive and the
// Windows task's restart-on-failure all start the bridge again; interrupted
// chats get their carry-on cards at boot, as after any crash.
//
// A sleeping machine freezes both threads. On waking, the worker's first
// check comes long after its previous one; a gap that large resets the count
// instead of looking like a stall, so a laptop lid never kills the bridge.

import { Worker } from 'node:worker_threads';

export const DEFAULT_STALL_MS = 120_000;
export const DEFAULT_CHECK_MS = 5_000;
export const DEFAULT_BEAT_MS = 1_000;
// A check that comes this many intervals late means the worker itself did
// not run (the machine slept, or the whole box was frozen): start counting
// again rather than blame the main thread.
export const SLEEP_GAP_FACTOR = 3;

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
  onError = () => {},
} = {}) {
  if (!(stallMs > 0)) return null;
  // [0] the heartbeat; [1] seconds since the epoch until which a stuck
  // main thread is expected (pause()).
  const counter = new Int32Array(new SharedArrayBuffer(8));
  const beatTimer = setInterval(() => { Atomics.add(counter, 0, 1); }, beatMs);
  if (typeof beatTimer.unref === 'function') beatTimer.unref();
  let worker;
  try {
    worker = new Worker(new URL('./stall-watchdog-worker.js', import.meta.url), {
      workerData: { counter, stallMs, checkMs },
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
      await worker.terminate();
    },
  };
}
