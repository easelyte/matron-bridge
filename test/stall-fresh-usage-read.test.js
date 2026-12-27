// A usage-limit stall decides once, on a fresh /usage reading, whether to move
// the session off Fable. A read that was already running when the session
// stalled may still show the meter just under its limit, so it must not be the
// one that decides. Runs the stall's own code, lifted from index.js.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeUsageReading, parseUsageLimits } from '../lib/usage-limits.js';
import { stallModelFallback } from '../lib/fable-fallback.js';
import { stallResetsAt } from '../lib/stall-detector.js';
import { accountKey, reconcileLimitsIdentity } from '../lib/box-status.js';
import { resetTime } from '../lib/user-time.js';
import { armFromStall, carryOnAfterSwitch, carryOnOf, FABLE_SWITCH_TEXT } from '../lib/auto-resume.js';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function between(from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`not found in index.js: ${from}`);
  return source.slice(start, end);
}
const refreshCode = between('function refreshUsageLimits(', '// The heartbeat\'s Claude read');
const syncCode = between('function syncClaudeIdentity(', '\n// Publish the session');
const switchCode = between('const FABLE_SWITCH_MAX_RETRIES', '\n// --- Coordinator session control');
const stallCode = between('        // The cached meters predate the stall', '      } else if (assistantCtxTokens) {').replace(/\}\s*$/, '}');

const inDays = (d) => `${new Date(Date.now() + d * 86_400_000).toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}, 6:59pm (UTC)`;
const usage = (fable) => `You are currently using your subscription to power your Claude Code usage

Current session: 20% used · resets ${inDays(1)}
Current week (all models): 60% used · resets ${inDays(4)}
Current week (Fable): ${fable}% used · resets ${inDays(4)}
`;

function setup() {
  const reads = [];
  const login = { account: 'account' };
  const session = {
    alive: true, roomId: 'room', workdir: '/repo', currentModel: 'claude-fable-5-2', _autoResume: null,
  };
  const context = vm.createContext({
    JOURNAL_ENABLED: true, LIMITS_REFRESH_MS: 1, DEFAULT_WORKDIR: '/repo', AGENT_CODEX: 'codex', shuttingDown: false, console,
    usageLimitsCache: { lines: null, attemptedAt: 0, inflight: null },
    refreshCodexLimits() {}, claudeSpawnable: () => true, 
    reconcileLimitsIdentity, accountKey, getAccountIdentity: () => ({ email: login.account }),
    claudeLogin: { revision: () => 1, snapshot: () => ({ state: 'ok' }), ok() {}, fail() {} },
    readClaudeLogin: async () => ({ loggedIn: true }),
    fetchUsageLimitsText: () => new Promise((resolve, reject) => { reads.push({ resolve, reject }); }),
    parseUsageLimits, mergeUsageReading, stallModelFallback, stallResetsAt, armFromStall, carryOnAfterSwitch, carryOnOf, FABLE_SWITCH_TEXT,
    resetTime, zoneFor: () => null, isClaudeSubscriptionBanner: () => true, lastClaudeLoginProbe: 0, CLAUDE_LOGIN_PROBE_MIN_MS: 0,
    usageMissLog: { ok() {}, miss() {} }, publishBoxStatus() {}, debug() {},
    controlOccupied: () => false, journalSessionCommandCtx: () => ({ sendReply() {} }),
    applyModelSwitch: vi.fn(() => true), persistControlState() {}, journalStatus() {}, postControlNotice() {},
    sessions: new Map([['room', session]]),
  });
  vm.runInContext(`${syncCode}\n${refreshCode}\n${switchCode}\nfunction onStall(session) {\n${stallCode}\n}`, context);
  const stall = () => {
    session._stall = { kind: 'usage_limit', model: 'claude-fable-5-2', since: Date.now() };
    context.onStall(session);
  };
  const read = (i, text) => vi.waitFor(() => { expect(reads.length).toBeGreaterThan(i); }).then(() => reads[i].resolve(text));
  const settled = () => vi.waitFor(() => { expect(context.usageLimitsCache.inflight).toBeNull(); });
  return { context, session, login, reads, stall, read, settled, switched: () => context.applyModelSwitch.mock.calls.map((c) => c[2]) };
}

describe('a Fable stall while a /usage read is already running', () => {
  let h;
  beforeEach(() => {
    h = setup();
    h.context.refreshUsageLimits('/repo', { force: true });
    expect(h.reads).toHaveLength(1);
    h.stall();
  });

  it('moves the session to Opus once a read made after the stall shows Fable spent', async () => {
    await h.read(0, usage(98));
    await h.read(1, usage(100));
    await vi.waitFor(() => { expect(h.switched()).toEqual(['opus']); });
    expect(h.session._autoResume.kind).toBe('model_recovery');
    expect(h.reads).toHaveLength(2);
  });

  it('does not decide on the earlier read, and leaves the session where it is when the fresh one shows room', async () => {
    await h.read(0, usage(100));
    await h.read(1, usage(50));
    await h.settled();
    await new Promise((r) => setTimeout(r, 5));
    expect(h.switched()).toEqual([]);
  });

  it('falls back to the earlier read when the fresh one fails', async () => {
    await h.read(0, usage(100));
    await vi.waitFor(() => { expect(h.reads).toHaveLength(2); });
    h.reads[1].reject(new Error('timed out'));
    await vi.waitFor(() => { expect(h.switched()).toEqual(['opus']); });
  });

  it.each([
    ['fails', () => h.reads[1].reject(new Error('timed out'))],
    ['is dropped', () => h.reads[1].resolve(usage(50))],
  ])('does not fall back to the reading of another login when the fresh one %s', async (_, end) => {
    await h.read(0, usage(100));
    await vi.waitFor(() => { expect(h.reads).toHaveLength(2); });
    h.session._stall.resets_at = 'earlier';
    h.login.account = 'another account';
    end();
    await h.settled();
    await new Promise((r) => setTimeout(r, 5));
    expect(h.switched()).toEqual([]);
    expect(h.session._stall.resets_at).toBe('earlier');
  });

  it('starts no further read while the bridge shuts down', async () => {
    h.context.shuttingDown = true;
    await h.read(0, usage(98));
    await h.settled();
    await new Promise((r) => setTimeout(r, 5));
    expect(h.reads).toHaveLength(1);
  });

  it('shares one fresh read between sessions that stall together', async () => {
    h.stall();
    h.stall();
    await h.read(0, usage(98));
    await h.read(1, usage(98));
    await h.settled();
    await new Promise((r) => setTimeout(r, 5));
    expect(h.reads).toHaveLength(2);
  });
});

it('leaves a later stall to its own read, after a real answer ended the first', async () => {
  const h = setup();
  const now = vi.spyOn(Date, 'now');
  const at = Date.now();
  h.stall();
  h.session._stall = null; // a real answer
  now.mockReturnValue(at + 1000);
  h.stall();
  now.mockRestore();
  await h.read(0, usage(100));
  await vi.waitFor(() => { expect(h.reads).toHaveLength(2); });
  expect(h.switched()).toEqual([]);
  expect(h.session._stall.resets_at).toBeUndefined();
  await h.read(1, usage(50));
  await h.settled();
  await new Promise((r) => setTimeout(r, 5));
  expect(h.switched()).toEqual([]);
  expect(h.session._stall.resets_at).toEqual(expect.any(String));
});

it('decides a later stall on its own read', async () => {
  const h = setup();
  h.stall();
  h.session._stall = null;
  await new Promise((r) => setTimeout(r, 5));
  h.stall();
  await h.read(0, usage(50));
  await h.read(1, usage(100));
  await vi.waitFor(() => { expect(h.switched()).toEqual(['opus']); });
});

it('does nothing for a stall that a model switch lifted before the read began', async () => {
  const h = setup();
  h.session._stall = null;
  h.context.onStall(h.session);
  await h.read(0, usage(100));
  await h.settled();
  await new Promise((r) => setTimeout(r, 5));
  expect(h.session._stall).toBeNull();
  expect(h.switched()).toEqual([]);
});

it('a stall with no read running makes one read and decides on it', async () => {
  const h = setup();
  h.stall();
  await h.read(0, usage(100));
  await vi.waitFor(() => { expect(h.switched()).toEqual(['opus']); });
  expect(h.reads).toHaveLength(1);
});
