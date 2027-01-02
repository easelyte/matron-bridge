import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readStartTicks, writeMetaAtomic } from '../bin/codex-producer.mjs';
import { CODEX_RUN_QUIET_MAX_MS, createCodexOpenRuns } from '../lib/codex-open-runs.js';
import { DEFAULT_CODEX_META_MAX_BYTES } from '../lib/codex-watcher.js';
import { processTableCommand } from '../lib/process-table.js';
import { WORK_HOLD_MAX_MS, liveWorkChildren, parseProcessTable } from '../lib/work-hold.js';

const T0 = 1_700_000_000_000;
const MINUTE = 60_000;

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-open-runs-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const dirOf = (sessionId) => path.join(root, sessionId, 'codex-runs');
const metaOf = (sessionId, runId) => path.join(dirOf(sessionId), `codex-${runId}.meta.json`);
const jsonlOf = (sessionId, runId) => path.join(dirOf(sessionId), `codex-${runId}.jsonl`);

function addRun(sessionId, { started = T0, suffix = 'abcd', wroteAt = null, ...meta } = {}) {
  const runId = `${started}-4242-${suffix}`;
  fs.mkdirSync(dirOf(sessionId), { recursive: true });
  fs.writeFileSync(metaOf(sessionId, runId), JSON.stringify({
    runId, wrapperPid: 4242, wrapperStartTicks: '99', deadlineTs: started + 24 * 3600_000, ...meta,
  }));
  if (wroteAt !== null) {
    fs.writeFileSync(jsonlOf(sessionId, runId), '{}\n');
    fs.utimesSync(jsonlOf(sessionId, runId), wroteAt / 1000, wroteAt / 1000);
  }
  return runId;
}

function tracker({ now = T0 + MINUTE, alive = () => true } = {}) {
  const state = { now };
  const fsImpl = { ...fs, constants: fs.constants, openSync: vi.fn(fs.openSync) };
  const isWrapperAlive = vi.fn(alive);
  const runs = createCodexOpenRuns({ root, fsImpl, isWrapperAlive, now: () => state.now });
  return { runs, state, fsImpl, isWrapperAlive };
}

describe('open Codex runs', () => {
  it('lists a run that is still going, for its session and across the root', () => {
    const a = addRun('chat-a');
    const b = addRun('chat-b', { suffix: 'beef' });
    const { runs, isWrapperAlive } = tracker();
    expect(runs.forSession('chat-a')).toEqual([{ sessionId: 'chat-a', runId: a }]);
    expect(isWrapperAlive.mock.calls[0][0]).toMatchObject({ wrapperPid: 4242, wrapperStartTicks: '99' });
    expect(runs.all().sort((x, y) => x.sessionId.localeCompare(y.sessionId))).toEqual([
      { sessionId: 'chat-a', runId: a }, { sessionId: 'chat-b', runId: b },
    ]);
  });

  it.each([
    ['finished', { exitCode: 0 }],
    ['failed', { exitCode: 1 }],
    ['interrupted', { interrupted: true }],
  ])('does not list a run that is %s', (_name, meta) => {
    addRun('chat', meta);
    expect(tracker().runs.forSession('chat')).toEqual([]);
  });

  it('still lists a run past the deadline in its record, which nothing enforces', () => {
    addRun('chat', { deadlineTs: T0 + 1, wroteAt: T0 + MINUTE });
    expect(tracker().runs.forSession('chat')).toHaveLength(1);
  });

  it('does not list a run whose wrapper is gone', () => {
    addRun('chat');
    expect(tracker({ alive: () => false }).runs.forSession('chat')).toEqual([]);
  });

  it('lets go of a run that started eight hours ago, however busy it is', () => {
    addRun('chat', { wroteAt: T0 + WORK_HOLD_MAX_MS });
    const { runs, state } = tracker({ now: T0 + WORK_HOLD_MAX_MS - 1 });
    expect(runs.forSession('chat')).toHaveLength(1);
    state.now += 1;
    expect(runs.forSession('chat')).toEqual([]);
  });

  it('lets go of a run that has written nothing for two hours, and holds again when it writes', () => {
    expect(CODEX_RUN_QUIET_MAX_MS).toBe(2 * 3600_000);
    const wroteAt = T0 + 30 * MINUTE;
    const runId = addRun('chat', { wroteAt });
    const { runs, state } = tracker({ now: wroteAt + CODEX_RUN_QUIET_MAX_MS - 1 });
    expect(runs.forSession('chat')).toHaveLength(1);
    state.now += 1;
    expect(runs.forSession('chat')).toEqual([]);
    fs.utimesSync(jsonlOf('chat', runId), state.now / 1000, state.now / 1000);
    expect(runs.forSession('chat')).toHaveLength(1);
  });

  it('counts the quiet time from the start when there is no transcript yet', () => {
    addRun('chat');
    const { runs, state } = tracker({ now: T0 + CODEX_RUN_QUIET_MAX_MS - 1 });
    expect(runs.forSession('chat')).toHaveLength(1);
    state.now += 1;
    expect(runs.forSession('chat')).toEqual([]);
  });

  it('does not list a run that starts in the future', () => {
    addRun('chat', { started: T0 + 2 * MINUTE });
    expect(tracker().runs.forSession('chat')).toEqual([]);
  });

  it('skips a malformed, invalid or oversized meta and still sees the run next to it', () => {
    const good = addRun('chat');
    fs.writeFileSync(metaOf('chat', `${T0}-1-0001`), '{"runId":');
    fs.writeFileSync(metaOf('chat', `${T0}-1-0002`), 'null');
    addRun('chat', { suffix: '0003', runId: `${T0}-1-ffff` });
    addRun('chat', { suffix: '0004', wrapperPid: 0 });
    addRun('chat', { suffix: '0005', wrapperStartTicks: 99 });
    addRun('chat', { suffix: '0006', deadlineTs: null });
    addRun('chat', { suffix: '0007', label: 'x'.repeat(DEFAULT_CODEX_META_MAX_BYTES) });
    fs.mkdirSync(metaOf('chat', `${T0}-1-0008`));
    fs.writeFileSync(path.join(dirOf('chat'), 'codex-nonsense.meta.json'), '{}');
    expect(tracker().runs.forSession('chat')).toEqual([{ sessionId: 'chat', runId: good }]);
  });

  it('reads a meta again after a half-written one, so a run is not lost', () => {
    const runId = addRun('chat');
    const whole = fs.readFileSync(metaOf('chat', runId));
    fs.writeFileSync(metaOf('chat', runId), whole.subarray(0, 20));
    const { runs } = tracker();
    expect(runs.forSession('chat')).toEqual([]);
    fs.writeFileSync(metaOf('chat', runId), whole);
    expect(runs.forSession('chat')).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('never follows a symlinked meta', () => {
    const runId = addRun('chat');
    fs.renameSync(metaOf('chat', runId), path.join(root, 'elsewhere.json'));
    fs.symlinkSync(path.join(root, 'elsewhere.json'), metaOf('chat', runId));
    expect(tracker().runs.forSession('chat')).toEqual([]);
  });

  it('answers none for a missing root, an unknown session and an unusable id', () => {
    const { runs } = tracker();
    expect(runs.forSession('nobody')).toEqual([]);
    addRun('chat');
    for (const id of [undefined, null, '', '.', '..', '../chat', 'a/b', 'a\0b', 42]) expect(runs.forSession(id)).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
    expect(runs.all()).toEqual([]);
  });

  it.each([['the root', () => root], ['one session folder', () => dirOf('chat-b')]])('says so when %s cannot be listed', (_name, blocked) => {
    addRun('chat-a');
    addRun('chat-b');
    const { runs, fsImpl } = tracker();
    const failWith = (code) => {
      fsImpl.readdirSync = (dir, ...rest) => {
        if (dir === blocked()) throw Object.assign(new Error(code), { code });
        return fs.readdirSync(dir, ...rest);
      };
    };
    failWith('EMFILE');
    expect(runs.all().unreadable).toBe(true);
    expect(runs.all()).toHaveLength(blocked() === root ? 0 : 1);
    // Nothing there is a plain answer.
    failWith('ENOENT');
    expect(runs.all().unreadable).toBeUndefined();
    fsImpl.readdirSync = fs.readdirSync;
    expect(runs.all().unreadable).toBeUndefined();
    expect(runs.all()).toHaveLength(2);
  });

  it('still needs the records of a session whose folder cannot be listed', () => {
    addRun('chat', { exitCode: 0 });
    const { runs, fsImpl } = tracker();
    const failWith = (code) => { fsImpl.readdirSync = () => { throw Object.assign(new Error(code), { code }); }; };
    failWith('EMFILE');
    expect(runs.inUse('chat')).toBe(true);
    failWith('ENOENT');
    expect(runs.inUse('chat')).toBe(false);
    fsImpl.readdirSync = fs.readdirSync;
    expect(runs.inUse('chat')).toBe(false);
  });

  it('counts a record it cannot read as open, within the caps, and reads it again later', () => {
    addRun('chat', { exitCode: 0 });
    const { runs, state, fsImpl } = tracker();
    const failWith = (code) => fsImpl.openSync.mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
    failWith('EIO');
    expect(runs.forSession('chat')).toHaveLength(1);
    expect(runs.all()).toHaveLength(1);
    state.now = T0 + CODEX_RUN_QUIET_MAX_MS;
    expect(runs.all()).toEqual([]);
    state.now = T0 + MINUTE;
    failWith('ENOENT');
    expect(runs.all()).toEqual([]);
    fsImpl.openSync.mockImplementation(fs.openSync);
    expect(runs.all()).toEqual([]);
  });

  it('sees a live run again after its process could not be looked at once', () => {
    addRun('chat');
    let alive = false;
    const { runs } = tracker({ alive: () => alive });
    expect(runs.all()).toEqual([]);
    alive = true;
    expect(runs.all()).toHaveLength(1);
  });

  it('still needs the records of a live run past the caps, until it ends', () => {
    const quiet = { alive: true };
    addRun('chat');
    const { runs } = tracker({ now: T0 + 2 * WORK_HOLD_MAX_MS, alive: () => quiet.alive });
    expect(runs.forSession('chat')).toEqual([]);
    expect(runs.inUse('chat')).toBe(true);
    quiet.alive = false;
    expect(runs.inUse('chat')).toBe(false);
    for (const id of [undefined, '..', 'nobody']) expect(runs.inUse(id)).toBe(false);
  });

  it('reads the meta of a finished run once', () => {
    addRun('chat', { exitCode: 0 });
    addRun('chat', { suffix: 'dead', interrupted: true });
    const { runs, fsImpl } = tracker();
    for (let i = 0; i < 3; i++) { runs.forSession('chat'); runs.all(); }
    expect(fsImpl.openSync).toHaveBeenCalledTimes(2);
  });

  it('forgets a finished run once its file is gone', () => {
    const runId = addRun('chat', { exitCode: 0 });
    const { runs } = tracker();
    expect(runs.forSession('chat')).toEqual([]);
    fs.rmSync(metaOf('chat', runId));
    expect(runs.forSession('chat')).toEqual([]);
    addRun('chat');
    expect(runs.forSession('chat')).toHaveLength(1);
  });

  it('forgets old finished runs of a session nobody asks about any more', () => {
    addRun('chat', { exitCode: 0 });
    const { runs, state, fsImpl } = tracker();
    runs.forSession('chat');
    state.now = T0 + WORK_HOLD_MAX_MS;
    runs.forSession('other');
    // Only a clock set back can show it: the run is read again.
    state.now = T0 + MINUTE;
    runs.forSession('chat');
    expect(fsImpl.openSync).toHaveBeenCalledTimes(2);
  });
});

// The case this exists for, with real processes: the run was started detached,
// so the process table no longer ties it to the chat's process.
describe.skipIf(process.platform !== 'linux')('a real detached run', () => {
  let chat = null;
  let runPid = null;
  afterEach(() => {
    if (runPid) { try { process.kill(runPid, 'SIGKILL'); } catch { /* already gone */ } }
    chat?.kill('SIGKILL');
    runPid = null;
    chat = null;
  });

  it('is missed by the process-tree check and seen here, until it ends', async () => {
    // The inner shell starts the run in a session of its own and exits, which
    // re-parents it; the outer one stays, as the chat's process does.
    chat = spawn('sh', ['-c', 'sh -c \'setsid sleep 60 >/dev/null 2>&1 & echo $!\'; exec sleep 60'], { stdio: ['ignore', 'pipe', 'ignore'] });
    runPid = await new Promise((resolve, reject) => {
      chat.once('error', reject);
      chat.stdout.once('data', (d) => resolve(Number(String(d).trim())));
    });
    expect(runPid).toBeGreaterThan(1);
    const { file, args } = processTableCommand();
    const table = () => parseProcessTable(execFileSync(file, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
    await vi.waitFor(() => {
      const now = table();
      expect(now.some((p) => p.pid === runPid)).toBe(true);
      expect(now.some((p) => p.pid === chat.pid)).toBe(true);
      expect(liveWorkChildren(chat.pid, now)).toEqual([]);
    }, { timeout: 5000 });

    const started = Date.now();
    const runId = `${started}-${runPid}-abcd`;
    fs.mkdirSync(dirOf('chat'), { recursive: true });
    writeMetaAtomic(dirOf('chat'), runId, {
      runId, wrapperPid: runPid, wrapperStartTicks: readStartTicks({ pid: runPid }), deadlineTs: started + 3600_000,
    });
    const runs = createCodexOpenRuns({ root });
    expect(runs.forSession('chat')).toEqual([{ sessionId: 'chat', runId }]);

    process.kill(runPid, 'SIGKILL');
    // Signalled once: the cleanup must not reach a later owner of the pid.
    runPid = null;
    await vi.waitFor(() => expect(runs.forSession('chat')).toEqual([]), { timeout: 5000 });
  });
});
