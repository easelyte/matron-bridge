import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { accountKey, codexStreamFresh } from '../lib/box-status.js';
import { mergeStreamLimits } from '../lib/usage-limits.js';
import { getPersistedAgentState, normalizeHistoryCursor } from '../lib/agent-handoff.js';

// Execute the real helpers without importing index.js's sockets and services.
const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function helper(name, dependencies) {
  const match = new RegExp(`(?:async )?function ${name}\\(`).exec(source);
  const end = source.indexOf('\n}\n', match.index) + 2;
  return vm.runInNewContext(`(${source.slice(match.index, end)})`, dependencies);
}

describe('Codex telemetry lifecycle', () => {
  it('forces a final read after an in-flight poll without double-counting', async () => {
    let release;
    const read = vi.fn().mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValue({ usage: { input_tokens: 12000 } });
    const session = { alive: true, roomId: 'room', claudeSessionId: 'thread' };
    const journalStatus = vi.fn();
    const refresh = helper('refreshCodexTelemetry', {
      codexTelemetryReader: { read }, sessions: new Map([['room', session]]), journalStatus,
    });
    const poll = refresh(session);
    const finish = refresh(session, { force: true });
    release({ usage: { input_tokens: 10000 }, context: { tokens: 1000, window: 258400 } });
    await Promise.all([poll, finish]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(session._codexNativeUsage.input_tokens).toBe(12000);
    expect(session._lastContextTokens).toBe(1000);
    expect(session._codexContextWindow).toBe(258400);
    expect(session._codexTelemetryInflight).toBeNull();
  });

  it('drops telemetry arriving after a provider/session replacement', async () => {
    let release;
    const session = { alive: true, roomId: 'room', claudeSessionId: 'thread' };
    const sessions = new Map([['room', session]]);
    const journalStatus = vi.fn();
    const refresh = helper('refreshCodexTelemetry', {
      codexTelemetryReader: { read: () => new Promise(resolve => { release = resolve; }) }, sessions, journalStatus,
    });
    const pending = refresh(session);
    sessions.set('room', { agent: 'claude' });
    release({ usage: { input_tokens: 12000 } });
    await pending;
    expect(session._codexNativeUsage).toBeUndefined();
    expect(journalStatus).not.toHaveBeenCalled();
  });

  it('feeds an identified live session into the box cache and skips only fresh live account reads', async () => {
    const now = Date.now();
    const account = { id: 'workspace' };
    const session = { alive: true, agent: 'codex', roomId: 'room', claudeSessionId: 'thread', _codexMetadata: { account } };
    const sessions = new Map([['room', session]]);
    const cache = { account, lines: null, fetchedAt: now - 600_000 };
    const codexLimits = { cache, refresh: vi.fn() };
    const changed = vi.fn();
    const receiveCodexLimits = helper('receiveCodexLimits', {
      JOURNAL_ENABLED: true, codexLimits, accountKey, mergeStreamLimits, streamLimitsStatus: { changed },
    });
    const limits = [{ id: 'codex:codex:primary', label: 'Codex · Weekly', percent: 21 }];
    const read = vi.fn().mockResolvedValue({ limits, limitsAt: now });
    const refresh = helper('refreshCodexTelemetry', {
      codexTelemetryReader: { read }, sessions, journalStatus: vi.fn(), receiveCodexLimits,
    });
    await refresh(session);
    expect(cache.lines).toEqual(limits);
    expect(cache.streamAt).toBe(now);
    await refresh(session);
    expect(changed).toHaveBeenCalledTimes(1);
    const sessionHasFreshCodexLimits = helper('sessionHasFreshCodexLimits', { codexLimits, accountKey, codexStreamFresh });
    const periodic = helper('refreshCodexLimits', {
      JOURNAL_ENABLED: true, codexLimits, codexStreamFresh, sessions, AGENT_CODEX: 'codex', sessionHasFreshCodexLimits,
    });
    periodic();
    expect(codexLimits.refresh).not.toHaveBeenCalled();
    cache.streamAt = now - 300_001;
    periodic();
    expect(codexLimits.refresh).toHaveBeenCalledTimes(1);
    cache.streamAt = now;
    // The live session moved to another account: the cache still describes
    // the old one, so the read must go ahead and pick up the change.
    session._codexMetadata = { account: { id: 'other-workspace' } };
    periodic();
    expect(codexLimits.refresh).toHaveBeenCalledTimes(2);
    session._codexMetadata = { account };
    sessions.clear();
    periodic();
    expect(codexLimits.refresh).toHaveBeenCalledTimes(3);
  });

  it('restores effort when resuming into a new room from inherited provider state', () => {
    const hydrate = helper('hydrateAgentState', {
      AGENT_CODEX: 'codex', otherAgent: () => 'claude', getPersistedAgentState, normalizeHistoryCursor,
    });
    const session = { agent: 'codex', codex: { effort: null }, chatHistory: [], totalUsage: {} };
    hydrate(session, { agentSessions: { codex: { sessionId: 'thread', effort: 'high', totalUsage: { input_tokens: 8000 } } } });
    expect(session.codex.effort).toBe('high');
    expect(session.totalUsage.input_tokens).toBe(8000);
  });
});
