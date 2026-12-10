import { describe, expect, it, vi } from 'vitest';
import { classifyClaudeAuthText, classifyCodexAuthError, createLoginTracker, buildLogins, isClaudeSubscriptionBanner, CLAUDE_SUBSCRIPTION_PROBE_ARGS } from '../lib/login-health.js';

describe('login health', () => {
  it.each(['Failed to authenticate', 'OAuth session expired', 'OAuth token has expired', 'could not be refreshed', 'Invalid API key', 'Please run /login', 'authentication_error', 'invalid_grant', 'token was revoked'])('classifies Claude %s', text => {
    expect(classifyClaudeAuthText(text)).toBe('expired');
  });
  it('prioritizes logout and ignores unrelated errors', () => {
    expect(classifyClaudeAuthText('Not logged in · Please run /login')).toBe('logged_out');
    for (const text of ['Rate limit exceeded', 'Overloaded', 'Network timeout', 'Estimated cost:', '']) {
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
  const { readFileSync } = await import('node:fs');
  const { EventEmitter } = await import('node:events');
  const { runInNewContext } = await import('node:vm');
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
    second.proc.stderr.emit('data', 'OAuth session expired');
    second.proc.emit('close', 1);
    expect(await probe).toEqual({ code: 1, kind: 'expired' });
  });

  it('runs the subscription probe with no MCP servers', () => {
    expect(CLAUDE_SUBSCRIPTION_PROBE_ARGS).toContain('--strict-mcp-config');
    expect(CLAUDE_SUBSCRIPTION_PROBE_ARGS).not.toContain('--mcp-config');
  });
});
