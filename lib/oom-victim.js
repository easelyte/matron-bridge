// Make a session's process tree the kernel's first choice when the machine
// runs out of memory (Linux).
//
// The bridge's sessions run whatever the agent starts: test runners,
// builds, browsers. When those use up the machine's memory and swap, the
// kernel's out-of-memory killer picks a victim by score: a process's memory
// use plus its `oom_score_adj` as a share (in thousandths) of RAM and swap.
// Desktop and user services commonly run with an adjustment of 100 to 200,
// which on a 16 GB machine outranks any process under a few gigabytes that
// has none. The killer then picks a 2 MB helper, the service manager starts
// it again, and nothing is freed: the machine stays out of memory for
// minutes while the processes that hold it all keep running. The bridge's
// main thread gets no time in that state, its stall watchdog
// (lib/stall-watchdog.js) sees two minutes without JavaScript and kills it,
// and every session on the machine goes down with it.
//
// So each agent process the bridge starts gets a high adjustment of its
// own, which its children inherit: the biggest process in some session's
// tree, usually the runaway test worker, is then killed first, its memory
// comes back at once, and the agent sees one failed command. The bridge
// itself keeps its own score. Raising the value needs no privilege; a
// failure (not Linux, the process already gone) changes nothing.
//
// The write happens in the same tick as the spawn, before the agent has
// started any child of its own, so the whole tree inherits it.
import fs from 'node:fs';

// Above the 200 to 300 that desktop services and browser helpers use,
// below the 1000 that means "always first".
export const DEFAULT_OOM_SCORE_ADJ = 500;

// A whole number from 0 (off) to 1000; anything else gives the fallback.
export function parseOomScoreAdj(raw, fallback = DEFAULT_OOM_SCORE_ADJ) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) return fallback;
  const n = Number(s);
  return n <= 1000 ? n : fallback;
}

// Best effort and never throws. True when the value was written.
// Synchronous on purpose: the write must land before the new process starts
// a child of its own, and a write to /proc never waits on a disk.
export function preferAsOomVictim(pid, {
  adj = DEFAULT_OOM_SCORE_ADJ,
  platform = process.platform,
  writeFileSync = fs.writeFileSync,
} = {}) {
  if (platform !== 'linux' || !Number.isInteger(pid) || pid <= 0 || !(adj > 0)) return false;
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, String(adj));
    return true;
  } catch {
    return false;
  }
}
