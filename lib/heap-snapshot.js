// A heap snapshot on request, kept private on the box, for finding what
// makes a bridge's heap grow.
//
// `kill -USR2 <bridge pid>` writes a V8 heap snapshot into a private folder
// (mode 0700; the file 0600) and logs its path. A snapshot holds everything
// in memory, tokens and conversation text included, so it never leaves the
// box: summarise it there with scripts/heap-snapshot-summary.mjs, which
// prints sizes and counts by kind of object and never any contents. Only the
// newest KEEP snapshots are kept.
//
// Writing a snapshot blocks the main thread (seconds for a few hundred
// megabytes) and needs memory of about the heap's size again, so it pauses
// the stall watchdog while it writes, and is refused when the heap is
// already past REFUSE_PCT of its limit, where the snapshot itself could run
// the box out of memory.
import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import { ensurePrivateDir } from './header-files.js';

export const KEEP = 2;
export const REFUSE_PCT = 60;
export const PAUSE_MS = 10 * 60_000;

export function writePrivateHeapSnapshot({
  dir,
  now = () => new Date(),
  heapStats = () => v8.getHeapStatistics(),
  write = (file) => v8.writeHeapSnapshot(file),
  pauseWatchdog = () => {},
  resumeWatchdog = () => {},
} = {}) {
  const stats = heapStats();
  // The exact share against the line; rounded only for the message.
  const exact = stats?.heap_size_limit ? (stats.used_heap_size / stats.heap_size_limit) * 100 : 0;
  if (exact >= REFUSE_PCT) {
    return { ok: false, reason: `heap at ${Math.round(exact)}% of its limit; a snapshot now could run the box out of memory` };
  }
  // A real folder of ours, never a symlink: the snapshot holds tokens and
  // conversation text, and old snapshots are deleted from this folder.
  ensurePrivateDir(dir);
  const file = path.join(dir, `bridge-${now().toISOString().replace(/[:.]/g, '-')}.heapsnapshot`);
  pauseWatchdog(PAUSE_MS);
  try {
    write(file);
  } catch (e) {
    // A failed write can leave a partial file; keeping it would let the
    // retention below count it as a snapshot and delete a good one.
    try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
    throw e;
  } finally {
    resumeWatchdog();
  }
  try { fs.chmodSync(file, 0o600); } catch { /* the folder is private either way */ }
  const old = fs.readdirSync(dir).filter((n) => n.endsWith('.heapsnapshot')).sort();
  for (const name of old.slice(0, Math.max(0, old.length - KEEP))) {
    try { fs.unlinkSync(path.join(dir, name)); } catch { /* next time */ }
  }
  return { ok: true, file };
}
