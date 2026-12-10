import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { classifyClaudeAuthText, claudeLoginConfirmed, classifyCodexAuthError, createLoginTracker, buildLogins, isClaudeSubscriptionBanner, CLAUDE_LOGIN_PROBE_MIN_MS } from '../lib/login-health.js';
import { mergeUsageReading } from '../lib/usage-limits.js';

describe('login health', () => {
  it.each(['Failed to authenticate: OAuth session expired and could not be refreshed', 'OAuth token has expired', 'Invalid API key · Please run /login'])('classifies Claude %s', text => {
    expect(classifyClaudeAuthText(text)).toBe('expired');
  });
  it('prioritizes logout and ignores unrelated errors', () => {
    expect(classifyClaudeAuthText('Not logged in · Please run /login')).toBe('logged_out');
    for (const text of ['Rate limit exceeded', 'Overloaded', 'Network timeout', 'Estimated cost:', 'Failed to authenticate: permission denied', 'A model quotes Not logged in · Please run /login', '']) {
      expect(classifyClaudeAuthText(text)).toBeNull();
      expect(classifyCodexAuthError(text)).toBeNull();
    }
  });
  it.each(['401 Unauthorized', 'Unauthorized', 'refresh token failed', 'invalid_grant', 'Please sign in again'])('classifies Codex %s', text => {
    expect(classifyCodexAuthError(text)).toBe('expired');
  });
  it('recognizes Codex logout and Claude banner', () => {
    expect(classifyCodexAuthError('codex account authentication required to read rate limits')).toBe('logged_out');
    expect(isClaudeSubscriptionBanner('You are currently using your subscription to power your Claude Code usage')).toBe(true);
    expect(isClaudeSubscriptionBanner('Estimated cost:')).toBe(false);
  });
  it('tracks confirmations and stable broken streaks, notifying only on transitions', () => {
    let time = 1;
    const claude = createLoginTracker({ now: () => time++ });
    const codex = createLoginTracker();
    const change = vi.fn();
    claude.onChange(change);
    expect(buildLogins({ claude, codex })).toBeNull();
    claude.ok({ expires_at: 100 });
    claude.ok();
    expect(claude.snapshot()).toEqual({ state: 'ok', checked_at: 2, expires_at: 100 });
    claude.fail('expired');
    claude.fail('expired');
    claude.fail('logged_out');
    expect(buildLogins({ claude, codex })).toEqual({ claude: { state: 'logged_out', checked_at: 5, since: 3, expires_at: 100 } });
    claude.ok({ expires_at: undefined });
    expect(claude.snapshot()).toEqual({ state: 'ok', checked_at: 6 });
    claude.fail('expired');
    expect(claude.snapshot()).toEqual({ state: 'expired', checked_at: 7, since: 7 });
    expect(change.mock.calls).toEqual([['ok'], ['expired'], ['logged_out'], ['ok'], ['expired']]);
    codex.ok();
    expect(Object.keys(buildLogins({ claude, codex }))).toEqual(['claude', 'codex']);
    codex.clear();
    expect(codex.snapshot()).toBeNull();
  });
});

describe('Claude login commands', async () => {
  const { EventEmitter } = await import('node:events');
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const start = source.indexOf('function runClaudeLoginCommand(');
  const command = source.slice(start, source.indexOf('\n}\n', start) + 2);
  function harness() {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    const spawn = vi.fn(() => proc);
    const run = runInNewContext(command + '\nrunClaudeLoginCommand', {
      spawn, process: { env: { CLAUDECODE: 'nested' } },
      stripJournalCreds: env => env, usageFetchProcs: new Set(),
      classifyClaudeAuthText, setTimeout, clearTimeout,
    });
    return { run, proc, spawn };
  }
  it('accepts logout exit 1, copies only allowed fields and parses expiry', async () => {
    const { run, proc, spawn } = harness();
    const promise = run('/repo', ['auth', 'status', '--json'], 20_000);
    proc.stdout.emit('data', JSON.stringify({
      loggedIn: false, authMethod: 'none', loginExpiresAt: '2027-01-03T03:47:11.312Z', extra: 'ignored',
    }));
    proc.emit('close', 1);
    expect(await promise).toEqual({ loggedIn: false, authMethod: 'none', expires_at: Date.parse('2027-01-03T03:47:11.312Z') });
    expect(spawn).toHaveBeenCalledWith('claude', ['auth', 'status', '--json'], expect.objectContaining({
      env: { CLAUDECODE: '' }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
  });
  it('ignores malformed status and classifies failed probe without returning diagnostics', async () => {
    const first = harness();
    const status = first.run('/repo', ['auth', 'status', '--json'], 20_000);
    first.proc.stdout.emit('data', 'invalid JSON');
    first.proc.emit('close', 0);
    expect(await status).toBeNull();
    const second = harness();
    const probe = second.run('/repo', ['-p', '--model', 'haiku'], 90_000);
    second.proc.stderr.emit('data', 'noise\n  OAuth token has expired  \n');
    second.proc.emit('close', 1);
    expect(await probe).toEqual({ code: 1, kind: 'expired' });
  });
});

describe('Claude assistant login confirmation', () => {
  const event = { type: 'assistant', message: { model: 'claude-haiku', usage: { input_tokens: 1 } } };
  it('accepts real parent usage without requiring a result event', () => {
    expect(claudeLoginConfirmed(event)).toBe(true);
    expect(claudeLoginConfirmed({ ...event, message: { usage: { cache_read_input_tokens: 12 } } })).toBe(true);
  });
  it.each([
    { ...event, isSidechain: true },
    { ...event, parent_tool_use_id: 'tool-a' },
    { ...event, isApiErrorMessage: true },
    { ...event, message: { ...event.message, model: '<synthetic>' } },
    { ...event, message: { usage: { input_tokens: 0, output_tokens: 0 } } },
    { ...event, message: { usage: { input_tokens: '1' } } },
    { ...event, message: {} },
    { ...event, type: 'user' },
  ])('rejects non-confirming record %#', record => {
    expect(claudeLoginConfirmed(record)).toBe(false);
  });
});

describe('Claude refresh login races', () => {
  function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
  }
  function harness({ lastProbe = -Infinity } = {}) {
    const identity = { current: 'account' };
    const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const start = source.indexOf('function refreshUsageLimits(');
    const auth = deferred();
    const usage = deferred();
    const probe = deferred();
    const started = deferred();
    const calls = { n: 0 };
    const tracker = createLoginTracker({ now: () => 1 });
    tracker.ok();
    const refresh = runInNewContext(source.slice(start, source.indexOf('\n}\n', start) + 2) + '\nrefreshUsageLimits', {
      JOURNAL_ENABLED: true, refreshCodexLimits() {}, syncClaudeIdentity() {},
      usageLimitsCache: {}, LIMITS_REFRESH_MS: 1, accountKey: x => x, getAccountIdentity: () => identity.current,
      claudeLogin: tracker, readClaudeLogin: () => auth.promise, fetchUsageLimitsText: () => usage.promise,
      parseUsageLimits: raw => ({ ok: raw === 'ok', lines: [] }), mergeUsageReading, isClaudeSubscriptionBanner,
      shuttingDown: false, lastClaudeLoginProbe: lastProbe, USAGE_PROBE_ARGS: [], CLAUDE_LOGIN_PROBE_MIN_MS,
      runClaudeLoginCommand: () => { calls.n++; started.resolve(); return probe.promise; },
      usageMissLog: { ok() {}, miss() {} }, publishBoxStatus() {}, debug() {},
      // Fork: refreshUsageLimits merges stream and /usage readings.
      mergeUsageReading: (_cache, lines) => lines,
    });
    return { tracker, identity, auth, usage, probe, started, calls, done: refresh('/repo', { force: true }) };
  }
  it('ignores logout from before a newer same-state turn confirmation', async () => {
    const h = harness();
    h.tracker.ok();
    h.auth.resolve({ loggedIn: false });
    h.usage.resolve('miss');
    await h.done;
    expect(h.tracker.snapshot().state).toBe('ok');
  });
  it('applies a logout seen under the same account', async () => {
    const h = harness();
    h.auth.resolve({ loggedIn: false });
    h.usage.resolve('miss');
    await h.done;
    expect(h.tracker.snapshot().state).toBe('logged_out');
  });
  it('ignores a logout seen across an account change', async () => {
    const h = harness();
    h.identity.current = 'other-account';
    h.auth.resolve({ loggedIn: false });
    h.usage.resolve('miss');
    await h.done;
    expect(h.tracker.snapshot().state).toBe('ok');
  });
  it('does not let stale usage success overwrite a newer failure', async () => {
    const h = harness();
    h.auth.resolve({ loggedIn: true });
    h.tracker.fail('expired');
    h.usage.resolve('ok');
    expect(await h.done).toBe(true);
    expect(h.tracker.snapshot().state).toBe('expired');
  });
  it.each([{ code: 0 }, { code: 1, kind: 'logged_out' }])('ignores stale probe %j', async result => {
    const h = harness();
    h.auth.resolve({ loggedIn: true, authMethod: 'claude.ai' });
    h.usage.resolve('miss');
    await h.started.promise;
    h.tracker.fail('expired');
    h.probe.resolve(result);
    await h.done;
    expect(h.tracker.snapshot().state).toBe('expired');
  });
  it('probes at most once every four hours', async () => {
    expect(CLAUDE_LOGIN_PROBE_MIN_MS).toBe(4 * 60 * 60 * 1000);
    const h = harness({ lastProbe: Date.now() - 3 * 60 * 60 * 1000 });
    h.auth.resolve({ loggedIn: true, authMethod: 'claude.ai' });
    h.usage.resolve('miss');
    await h.done;
    expect(h.calls.n).toBe(0);
    const later = harness({ lastProbe: Date.now() - CLAUDE_LOGIN_PROBE_MIN_MS - 1000 });
    later.auth.resolve({ loggedIn: true, authMethod: 'claude.ai' });
    later.usage.resolve('miss');
    await later.started.promise;
    later.probe.resolve({ code: 0 });
    await later.done;
    expect(later.calls.n).toBe(1);
  });
  it('applies fresh probe results', async () => {
    const h = harness();
    h.auth.resolve({ loggedIn: true, authMethod: 'claude.ai' });
    h.usage.resolve('miss');
    await h.started.promise;
    h.probe.resolve({ code: 0 });
    await h.done;
    expect(h.tracker.snapshot().state).toBe('ok');
  });
});
