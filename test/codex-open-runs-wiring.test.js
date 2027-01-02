import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bridgeRestartResponse } from '../lib/bridge-restart.js';
import { createCodexOpenRuns } from '../lib/codex-open-runs.js';
import { removeCodexSinkForSession } from '../lib/codex-paths.js';
import { hasInflightInput } from '../lib/inflight-input.js';
import { WORK_HOLD_MAX_MS, liveWorkChildren, workHold } from '../lib/work-hold.js';

// Execute index.js's own functions against real run records in a temp root,
// without booting the bridge.
const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const now = 1_700_000_000_000;

function source(name) {
  const start = index.indexOf(`function ${name}(`);
  expect(start, `function ${name} is missing from index.js`).toBeGreaterThan(-1);
  return index.slice(start, index.indexOf('\n}\n', start) + 3);
}

let root;
let running;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-open-wiring-'));
  running = true;
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function addRun(sessionId, suffix = 'abcd', started = now - 60_000) {
  const dir = path.join(root, sessionId, 'codex-runs');
  const runId = `${started}-4242-${suffix}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `codex-${runId}.meta.json`), JSON.stringify({
    runId, wrapperPid: 4242, wrapperStartTicks: '99', deadlineTs: now + 3600_000,
  }));
}

function load(sessions, { unreadable = false, openSync = fs.openSync, readdirSync = fs.readdirSync } = {}) {
  const readProcessTable = vi.fn(() => (unreadable ? Object.assign([], { unreadable: true }) : [{ pid: 10, ppid: 1, args: 'claude' }]));
  const codexOpenRuns = createCodexOpenRuns({ root, fsImpl: { ...fs, openSync, readdirSync }, isWrapperAlive: () => running, now: () => now });
  const names = ['sessionsHoldingRestart', 'sessionWorkHold', 'sessionHasBackgroundWork', 'teardownSubagentTracking'];
  const fns = vm.runInNewContext(`${names.map(source).join('\n')}\n({ ${names.join(', ')} });`, {
    sessions: new Map(sessions.map((s) => [s.roomId, s])),
    codexOpenRuns,
    removeCodexSinkForSession: (id) => removeCodexSinkForSession(id, { root }),
    readProcessTable, workHold, liveWorkChildren, hasInflightInput,
    handoffIdleSince: (s) => s.lastActivity,
    sessionChildPid: () => 10,
    MCP_SERVER_SIGNATURES: [], debug: () => {}, Date: { now: () => now },
    process: { env: { MATRON_CODEX_VIZ: '1' } },
  });
  return { ...fns, readProcessTable, codexOpenRuns };
}

const chat = (extra = {}) => ({ roomId: 'room', claudeSessionId: 'chat', alive: true, busy: false, lastActivity: now, ...extra });
const dryRun = (holds) => bridgeRestartResponse({ method: 'GET', watcher: { requested: null }, holds });

describe.each([false, true])('a detached Codex run holds a restart (unreadable process table: %s)', (unreadable) => {
  it('while its chat is live', () => {
    addRun('chat');
    const session = chat();
    const { sessionsHoldingRestart } = load([session], { unreadable });
    expect(sessionsHoldingRestart()).toEqual({ holders: [{ session, reason: '1 Codex run still open' }], unreadable, codexRuns: 1 });
    running = false;
    expect(sessionsHoldingRestart()).toEqual({ holders: [], unreadable, codexRuns: 0 });
  });

  it('counts as background work after a turn, for the marker and the lease', () => {
    addRun('chat');
    const session = chat();
    const table = Object.assign([], unreadable ? { unreadable: true } : {});
    const { sessionHasBackgroundWork } = load([session]);
    expect(sessionHasBackgroundWork(session, table, now)).toBe(true);
    running = false;
    expect(sessionHasBackgroundWork(session, table, now)).toBe(false);
  });
});

describe('a Codex run and its chat', () => {
  it('holds the idle reaper too, through the shared check', () => {
    addRun('chat');
    const { sessionWorkHold } = load([]);
    expect(sessionWorkHold(chat(), now, now, [])).toEqual({ reason: '1 Codex run still open' });
    expect(sessionWorkHold(chat({ claudeSessionId: 'other' }), now, now, [])).toBeNull();
  });

  it('is listed once, under its chat, also when the chat is past its own idle cap', () => {
    addRun('chat');
    const busy = chat({ busy: true });
    expect(load([busy]).sessionsHoldingRestart().holders).toEqual([{ session: busy, reason: 'turn in progress' }]);
    const idle = chat({ lastActivity: now - 2 * WORK_HOLD_MAX_MS });
    expect(load([idle]).sessionsHoldingRestart().holders).toEqual([{ session: idle, reason: '1 Codex run still open' }]);
  });

  it('holds with no room in the dry run when the chat is gone, whether or not another chat is live', async () => {
    addRun('chat');
    addRun('chat', 'beef');
    const gone = [{ roomId: null, reason: '2 Codex runs still open' }];
    const empty = load([]);
    expect((await dryRun(empty.sessionsHoldingRestart)).body.holders).toEqual(gone);
    expect(empty.readProcessTable).not.toHaveBeenCalled();
    for (const session of [chat({ alive: false }), chat({ claudeSessionId: 'other' })]) {
      expect((await dryRun(load([session]).sessionsHoldingRestart)).body.holders).toEqual(gone);
    }
    running = false;
    expect((await dryRun(load([]).sessionsHoldingRestart)).body.holders).toEqual([]);
  });

  it('reports unreadable, and holds nothing, when the records cannot be listed', async () => {
    addRun('chat');
    const readdirSync = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
    expect((await dryRun(load([], { readdirSync }).sessionsHoldingRestart)).body).toMatchObject({ holders: [], unreadable: true, codexRuns: 0 });
  });

  it('gives GET /restart the count from the same records, whether the chat is live, busy or gone', async () => {
    addRun('chat');
    addRun('busy');
    addRun('gone');
    const { sessionsHoldingRestart, codexOpenRuns } = load([chat(), chat({ roomId: 'room-2', claudeSessionId: 'busy', busy: true })]);
    const get = () => dryRun(sessionsHoldingRestart);
    const scan = vi.spyOn(codexOpenRuns, 'all');
    const perChat = vi.spyOn(codexOpenRuns, 'forSession');
    const { body } = await get();
    expect(body.codexRuns).toBe(3);
    expect(body.holders).toHaveLength(3);
    // One scan decides both, so they cannot disagree.
    expect(scan).toHaveBeenCalledTimes(1);
    expect(perChat).not.toHaveBeenCalled();
    running = false;
    expect((await get()).body.codexRuns).toBe(0);

    expect(index).toContain('const codexOpenRuns = createCodexOpenRuns({ root: codexSinksRoot() });');
  });
});

describe('the keep-awake lease', () => {
  // One tick of index.js's own reaper; returns the lease it leaves behind.
  async function tick(sessions) {
    let run;
    const refreshKeepAwakeMarker = vi.fn();
    const context = {
      sessions: new Map(sessions.map((s) => [s.roomId, s])),
      codexOpenRuns: createCodexOpenRuns({ root, isWrapperAlive: () => running, now: () => now }),
      refreshKeepAwakeMarker,
      setInterval: (fn) => { run = fn; return { unref() {} }; },
      Date: { now: () => now }, shuttingDown: false,
      SESSION_IDLE_TIMEOUT_MS: 3600_000, SESSION_IDLE_CHECK_MS: 1, WORK_HOLD_LEASE_MS: 1000, PRE_REAP_HANDOFF: {},
      pastIdleTimeout: () => false, handoffIdleSince: (s) => s.lastActivity, handoffDue: () => false, controlOccupied: () => false,
      refreshTransferHold: () => {}, sweepTransferInbox: () => {},
    };
    vm.runInNewContext(`${source('startIdleReaper')}\nstartIdleReaper();`, context);
    await run();
    expect(refreshKeepAwakeMarker).toHaveBeenCalledTimes(1);
    return { until: context.workHoldUntil, work: context.workHoldSessions };
  }

  it('is renewed for a run whose chat is gone, until the run ends', async () => {
    addRun('chat');
    const held = { until: now + 1000, work: 1 };
    expect(await tick([])).toEqual(held);
    expect(await tick([chat({ alive: false })])).toEqual(held);
    expect(await tick([chat({ _autoStopped: true })])).toEqual(held);
    running = false;
    expect(await tick([])).toEqual({ until: 0, work: 0 });
  });

  it('leaves a run of a live chat to that chat, and lapses with the caps', async () => {
    addRun('chat');
    expect(await tick([chat()])).toEqual({ until: 0, work: 0 });
    fs.rmSync(path.join(root, 'chat'), { recursive: true });
    addRun('chat', 'abcd', now - WORK_HOLD_MAX_MS);
    expect(await tick([])).toEqual({ until: 0, work: 0 });
  });
});

describe('the run records at teardown', () => {
  const sink = () => fs.existsSync(path.join(root, 'chat'));

  it('stay while a run is open, and go at the second teardown once it has ended', () => {
    addRun('chat');
    const session = chat({ alive: false });
    const { teardownSubagentTracking } = load([session]);
    teardownSubagentTracking(session);
    expect(sink()).toBe(true);
    running = false;
    teardownSubagentTracking(session);
    expect(sink()).toBe(false);
  });

  it('stay for a live run that has been quiet too long to hold a restart, so it can hold again', () => {
    addRun('chat', 'abcd', now - 3 * 3600_000);
    const session = chat({ alive: false });
    const { teardownSubagentTracking, sessionsHoldingRestart } = load([session]);
    expect(sessionsHoldingRestart().holders).toEqual([]);
    teardownSubagentTracking(session);
    expect(sink()).toBe(true);
    const transcript = path.join(root, 'chat', 'codex-runs', `codex-${now - 3 * 3600_000}-4242-abcd.jsonl`);
    fs.writeFileSync(transcript, '{}\n');
    fs.utimesSync(transcript, now / 1000, now / 1000);
    expect(sessionsHoldingRestart().holders).toHaveLength(1);
  });

  it('stay when the record cannot be read', () => {
    addRun('chat');
    const session = chat({ alive: false });
    const { teardownSubagentTracking, codexOpenRuns } = load([session], { openSync: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } });
    expect(codexOpenRuns.all()).toHaveLength(1);
    teardownSubagentTracking(session);
    expect(sink()).toBe(true);
  });

  it('go at once when no run is open', () => {
    addRun('chat');
    running = false;
    const session = chat({ alive: false });
    load([session]).teardownSubagentTracking(session);
    expect(sink()).toBe(false);
  });
});
