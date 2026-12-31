// Durable record of every workdir ever used through the bridge, for the
// folder picker (`recent_folders` RPC). The picker used to derive folders
// from the persisted session store alone — but session records are deleted
// when a native session goes stale (index.js's resume cleanup), taking their
// folder with them. This store is append-only: folders are only ever added
// or freshened, never removed, so the suggestion list survives session
// churn. Directories that stop existing are filtered at listing time by the
// RPC handler, not deleted here — a worktree that comes back gets its
// history back. The one exception is `leaveOut(path)`: folders nobody should
// start a session in (those of people chats). They are never added, and one
// that is in the file already is dropped when it is read.
//
// File format: a flat JSON map of absolute path -> lastUsed epoch ms.
// Injectable fs/log in the style of the other lib factories; all I/O fails
// open (a folder list is a convenience, never worth crashing the bridge).

import nodeFs from 'fs';

import { atomicWriteFileSync } from './atomic-write.js';

// persistSession fires on every message; rewriting the file that often buys
// nothing (freshness only drives sort order). Skip touches until the stored
// timestamp is this stale.
const DEFAULT_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export function createRecentFolders({
  file,
  fs = nodeFs,
  minTouchIntervalMs = DEFAULT_TOUCH_INTERVAL_MS,
  leaveOut = () => false,
  log = console,
} = {}) {
  let folders = {};
  let dropped = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [p, ts] of Object.entries(parsed)) {
        if (leaveOut(p)) dropped = true;
        else if (typeof p === 'string' && p && typeof ts === 'number') folders[p] = ts;
      }
    }
  } catch { /* missing or corrupt file — start empty, first touch recreates it */ }

  // Atomic write (PR #151): this is the SOLE durable copy of the folder
  // history, so a truncating in-place rewrite is unsafe — a kill / power loss
  // / ENOSPC / short write after truncation corrupts the only file, and the
  // constructor's parse-failure recovery then silently starts empty and the
  // next touch overwrites the evidence, losing every remembered folder.
  // lib/atomic-write.js owns the temp-sibling + rename dance (and the full
  // failure story); last-writer-wins on the final rename is acceptable for an
  // append-only convenience cache — a full read-merge-write lock would be
  // disproportionate here. The durable `file` is untouched by a failed save.
  const save = () => {
    try {
      atomicWriteFileSync(file, JSON.stringify(folders, null, 2), { fs });
    } catch (e) {
      log.warn?.(`[recent-folders] save failed: ${e?.message || e}`);
    }
  };

  if (dropped) save();

  // Record (or freshen) one folder in memory; returns whether anything
  // changed. Timestamps never regress, and a touch within the debounce
  // interval of the stored value is dropped.
  const touchInMemory = (workdir, ts) => {
    if (typeof workdir !== 'string' || !workdir || leaveOut(workdir)) return false;
    const stamp = typeof ts === 'number' && ts >= 0 ? ts : 0;
    const prev = folders[workdir];
    if (prev !== undefined && stamp - prev < minTouchIntervalMs) return false;
    folders[workdir] = stamp;
    return true;
  };

  return {
    touch(workdir, ts) {
      if (!touchInMemory(workdir, ts)) return false;
      save();
      return true;
    },

    // Bulk import (startup seeding from the persisted session store): one
    // write for the whole batch, same never-regress rule per entry.
    seedFrom(entries) {
      let changed = false;
      for (const e of Array.isArray(entries) ? entries : []) {
        if (touchInMemory(e?.path, e?.lastUsed)) changed = true;
      }
      if (changed) save();
      return changed;
    },

    list() {
      return Object.entries(folders)
        .map(([p, ts]) => ({ path: p, lastUsed: ts }))
        .sort((a, b) => b.lastUsed - a.lastUsed);
    },
  };
}
