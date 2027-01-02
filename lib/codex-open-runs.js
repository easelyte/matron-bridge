// Codex runs that are still going, read from the records the producer leaves
// for the Codex live view (bin/codex-producer.mjs, MATRON_CODEX_VIZ=1).
//
// An agent often starts a long run detached (`setsid nohup codex exec … &`).
// It is then no descendant of the chat's process, so liveWorkChildren
// (lib/work-hold.js) cannot see it, yet it stays in the bridge service's
// cgroup and dies with it when the bridge restarts. Its record still says
// whose it is and whether it has ended.
//
// Asked at every restart poll and at turn ends, so it stays cheap: the age is
// read off the file name before the file is opened, and a run whose record says
// it ended is not read again. Never throws. A record that cannot be read for a
// reason of its own (an I/O error, too many open files) counts as open, within
// the same caps: missing it could cut a run off, or delete its record. A folder
// that cannot be listed names no run, so it holds nothing (no cap would end that
// hold); all() then marks its list `unreadable`, so the count is not taken for
// "nothing is running".
//
// The record's `deadlineTs` is not used: the producer only writes it down, so
// a run can be hard at work after it. The caps here decide instead.
import nodeFs from 'node:fs';
import path from 'node:path';
import { isValidCodexRunId } from './codex-convos.js';
import { isWrapperAlive as defaultIsWrapperAlive } from './codex-liveness.js';
import { DEFAULT_CODEX_META_MAX_BYTES } from './codex-watcher.js';
import { WORK_HOLD_MAX_MS } from './work-hold.js';

// A run that has written nothing for this long no longer holds anything. A
// healthy run can be quiet for a long while during one command (a full test
// suite, a build), so this is generous; a hung one is quiet forever.
export const CODEX_RUN_QUIET_MAX_MS = 2 * 3600 * 1000;

// Nothing there is an answer; any other failure to list a folder is not.
const isMissing = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';

const META_NAME = /^codex-(.+)\.meta\.json$/;

// One path segment under the root, nothing else.
const usable = (sessionId) => typeof sessionId === 'string' && sessionId !== '' && sessionId !== '.' && sessionId !== '..' && !/[/\\\0]/.test(sessionId);

// A runId begins with its start time in epoch milliseconds.
const startedAt = (runId) => Number(runId.slice(0, 13));

export function createCodexOpenRuns({ root, fsImpl = nodeFs, isWrapperAlive = defaultIsWrapperAlive, now = Date.now }) {
  // sessionId -> Set of runIds whose record says they ended, which is final. A
  // wrapper that looks dead is asked about again: one failed look at the
  // process must not hide a live run for good.
  const ended = new Map();

  // The checks of the live view's own reader (lib/codex-watcher.js _readMeta).
  // { meta } for a valid record, { unreadable } when it could not be read, and
  // null for anything that is not a record right now.
  function readMeta(file, runId) {
    let fd;
    try {
      const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = nodeFs.constants;
      fd = fsImpl.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      const stat = fsImpl.fstatSync(fd);
      if (!stat.isFile() || stat.size > DEFAULT_CODEX_META_MAX_BYTES) return null;
      const meta = JSON.parse(fsImpl.readFileSync(fd, 'utf8'));
      const valid = meta?.runId === runId
        && Number.isInteger(meta.wrapperPid) && meta.wrapperPid > 0
        && typeof meta.wrapperStartTicks === 'string' && meta.wrapperStartTicks.length > 0
        && Number.isFinite(meta.deadlineTs);
      return valid ? { meta } : null;
    } catch (error) {
      // Gone, a symlink, or half-written: no record. Anything else is unknown.
      if (error instanceof SyntaxError || error?.code === 'ENOENT' || error?.code === 'ELOOP') return null;
      return { unreadable: true };
    } finally {
      if (fd !== undefined) { try { fsImpl.closeSync(fd); } catch { /* already closed */ } }
    }
  }

  function lastWroteAt(dir, runId) {
    try { return fsImpl.lstatSync(path.join(dir, `codex-${runId}.jsonl`)).mtimeMs; } catch { return startedAt(runId); }
  }

  const tooOld = (runId, t) => t - startedAt(runId) >= WORK_HOLD_MAX_MS;

  // A session that is never asked about again would keep its entries, so runs
  // past the age cap, which are no longer opened anyway, are dropped here.
  function forgetOld(t) {
    for (const [sessionId, runIds] of ended) {
      for (const runId of runIds) if (tooOld(runId, t)) runIds.delete(runId);
      if (!runIds.size) ended.delete(sessionId);
    }
  }

  // `capped: false` also lists live runs that no longer hold anything. The list
  // carries `unreadable: true` when the folder could not be listed.
  function openIn(sessionId, t, { capped = true } = {}) {
    const dir = path.join(root, sessionId, 'codex-runs');
    const known = ended.get(sessionId);
    // Rebuilt from the files that are there, so an entry goes with its file.
    ended.delete(sessionId);
    let names;
    try { names = fsImpl.readdirSync(dir); } catch (error) { return isMissing(error) ? [] : Object.assign([], { unreadable: true }); }
    const stillEnded = new Set();
    const open = [];
    for (const name of names) {
      const runId = META_NAME.exec(name)?.[1];
      if (!isValidCodexRunId(runId) || startedAt(runId) > t || (capped && tooOld(runId, t))) continue;
      if (known?.has(runId)) { stillEnded.add(runId); continue; }
      const record = readMeta(path.join(dir, name), runId);
      if (!record) continue;
      const { meta } = record;
      if (meta && (Object.hasOwn(meta, 'exitCode') || meta.interrupted)) { stillEnded.add(runId); continue; }
      if (meta && !isWrapperAlive(meta)) continue;
      if (capped && t - lastWroteAt(dir, runId) >= CODEX_RUN_QUIET_MAX_MS) continue;
      open.push({ sessionId, runId });
    }
    if (stillEnded.size) ended.set(sessionId, stillEnded);
    return open;
  }

  return {
    // The open runs of one session: [{ sessionId, runId }].
    forSession(sessionId) {
      if (!usable(sessionId)) return [];
      const t = now();
      forgetOld(t);
      return openIn(sessionId, t);
    },
    // Whether a session's records are still needed: a run that is alive, though
    // it may be past the caps, can write again and hold again. Yes when the
    // folder cannot be listed: a live run may be in it.
    inUse(sessionId) {
      if (!usable(sessionId)) return false;
      const live = openIn(sessionId, now(), { capped: false });
      return !!live.unreadable || live.length > 0;
    },
    // The open runs of every session with a record, live or not. The list
    // carries `unreadable: true` when a folder could not be listed, so runs may
    // be missing from it.
    all() {
      const t = now();
      forgetOld(t);
      let entries;
      try { entries = fsImpl.readdirSync(root, { withFileTypes: true }); } catch (error) { return isMissing(error) ? [] : Object.assign([], { unreadable: true }); }
      const lists = entries.filter((e) => e.isDirectory()).map((e) => openIn(e.name, t));
      return Object.assign(lists.flat(), lists.some((l) => l.unreadable) ? { unreadable: true } : {});
    },
  };
}
