import { describe, it, expect, vi } from 'vitest';
import { buildLimits } from '../lib/spawn-capacity.js';
import {
  createCodexLimitsRefresher, isWireLimitLine, BOX_LIMIT_LINES_MAX, BOX_STATUS_REPUBLISH_MS,
  accountKey, reconcileLimitsIdentity, upcomingWeeklyReset, claudeLimitsHeartbeatDue,
  idleLimitsRefreshMs, shutdownLimitsWaitMs, PRE_RESET_WINDOW_MS, DEFAULT_IDLE_LIMITS_REFRESH_MS,
  DEFAULT_SHUTDOWN_LIMITS_WAIT_MS,
} from '../lib/box-status.js';

const claude = (n) => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, label: `Claude ${i}`, percent: i }));
const codex = (n) => Array.from({ length: n }, (_, i) => ({
  id: `codex:codex:${i}`, label: `Codex · ${i}`, percent: 10 + i, resets_at: '2026-09-27T00:00:00.000Z', resets: '9/27 00:00 UTC',
}));

describe('buildLimits with codex lines (contract §1)', () => {
  it('keeps the legacy one-argument behaviour', () => {
    const lines = claude(2);
    expect(buildLimits({ lines, fetchedAt: 5 })).toEqual({ as_of: 5, lines, claude: { as_of: 5 } });
  });

  it('puts Claude lines first, then Codex lines', () => {
    const out = buildLimits({ lines: claude(2), fetchedAt: 5 }, { lines: codex(2), fetchedAt: 9 });
    expect(out.as_of).toBe(5); // oldest of the two samples
    expect(out.lines.map((l) => l.id)).toEqual(['c0', 'c1', 'codex:codex:0', 'codex:codex:1']);
  });

  it('caps the merged list at 12, dropping Codex lines past the cap', () => {
    const out = buildLimits({ lines: claude(10), fetchedAt: 5 }, { lines: codex(4), fetchedAt: 9 });
    expect(BOX_LIMIT_LINES_MAX).toBe(12);
    expect(out.lines).toHaveLength(12);
    expect(out.lines.slice(0, 10).map((l) => l.id)).toEqual(claude(10).map((l) => l.id));
    expect(out.lines.slice(10).map((l) => l.id)).toEqual(['codex:codex:0', 'codex:codex:1']);
  });

  it('reports Codex lines alone (as_of from the codex cache) while the Claude cache is cold', () => {
    const out = buildLimits({ lines: null, fetchedAt: 0 }, { lines: codex(1), fetchedAt: 9 });
    expect(out).toEqual({ as_of: 9, lines: codex(1), codex: { as_of: 9 } });
  });

  it('stamps the merged block with its OLDEST sample', () => {
    expect(buildLimits({ lines: claude(1), fetchedAt: 500 }, { lines: codex(1), fetchedAt: 100 }).as_of).toBe(100);
    expect(buildLimits({ lines: claude(1), fetchedAt: 100 }, { lines: codex(1), fetchedAt: 500 }).as_of).toBe(100);
    // Codex lines all dropped (cap / invalid) -> only Claude's time counts.
    expect(buildLimits({ lines: claude(12), fetchedAt: 500 }, { lines: codex(1), fetchedAt: 100 }).as_of).toBe(500);
  });

  it('reports each provider\'s own sample time beside the deprecated combined as_of', () => {
    const out = buildLimits({ lines: claude(1), fetchedAt: 500 }, { lines: codex(1), fetchedAt: 100 });
    expect(out.claude).toEqual({ as_of: 500 });
    expect(out.codex).toEqual({ as_of: 100 });
    expect(out.as_of).toBe(100);
    // A provider whose lines are all dropped gets no block.
    expect(buildLimits({ lines: claude(12), fetchedAt: 500 }, { lines: codex(1), fetchedAt: 100 })).not.toHaveProperty('codex');
    expect(buildLimits({ lines: null, fetchedAt: 0 }, { lines: codex(1), fetchedAt: 9 })).not.toHaveProperty('claude');
  });

  it('drops Codex lines the journal would reject rather than invalidating the whole block', () => {
    const bad = [
      { id: 'codex:x', label: 'x'.repeat(101), percent: 1 },
      { id: 'codex:y', label: 'ok', percent: 1.5 },
      { id: 'codex:z', label: 'ok', percent: 5, resets_at: 'x'.repeat(41) },
      null,
    ];
    const out = buildLimits({ lines: claude(1), fetchedAt: 5 }, { lines: [...bad, ...codex(1)], fetchedAt: 9 });
    expect(out.lines.map((l) => l.id)).toEqual(['c0', 'codex:codex:0']);
  });

  it('null when both caches are cold or empty', () => {
    expect(buildLimits({ lines: null, fetchedAt: 0 }, { lines: null, fetchedAt: 0 })).toBeNull();
    expect(buildLimits({ lines: [], fetchedAt: 3 }, { lines: [], fetchedAt: 3 })).toBeNull();
    expect(buildLimits(null, null)).toBeNull();
  });
});

describe('isWireLimitLine', () => {
  it('accepts a codexLimitLines-shaped line', () => {
    expect(isWireLimitLine(codex(1)[0])).toBe(true);
  });
  it('rejects wrong types / out-of-range percent', () => {
    expect(isWireLimitLine({ id: '', label: 'a', percent: 1 })).toBe(false);
    expect(isWireLimitLine({ id: 'a', label: 'a', percent: 101 })).toBe(false);
    expect(isWireLimitLine({ id: 'a', label: 'a', percent: -1 })).toBe(false);
    expect(isWireLimitLine({ id: 'a', label: 'a', percent: 5, resets: 7 })).toBe(false);
    expect(isWireLimitLine([])).toBe(false);
  });
});

describe('BOX_STATUS_REPUBLISH_MS', () => {
  it('is five minutes', () => { expect(BOX_STATUS_REPUBLISH_MS).toBe(300_000); });
});

describe('createCodexLimitsRefresher', () => {
  const mk = (over = {}) => {
    let t = 1_000_000;
    const onFresh = vi.fn();
    const read = vi.fn(async () => ({ limits: codex(2), limitsError: null }));
    const r = createCodexLimitsRefresher({
      read, available: () => true, refreshMs: 300_000, now: () => t, onFresh, ...over,
    });
    return { r, read, onFresh, advance: (ms) => { t += ms; } };
  };

  it('fetches, caches the lines, and fires onFresh', async () => {
    const { r, read, onFresh } = mk();
    await expect(r.refresh()).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(r.cache.lines).toEqual(codex(2));
    expect(r.cache.fetchedAt).toBe(1_000_000);
    expect(onFresh).toHaveBeenCalledTimes(1);
  });

  it('throttles to refreshMs and coalesces concurrent calls', async () => {
    const { r, read, advance } = mk();
    const a = r.refresh();
    const b = r.refresh();
    expect(a).toBe(b);
    await a;
    expect(r.refresh()).toBeNull();
    advance(299_999);
    expect(r.refresh()).toBeNull();
    advance(1);
    await r.refresh();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('never runs when the box cannot run Codex (and holds no lines)', () => {
    const { r, read } = mk({ available: () => false });
    expect(r.refresh()).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(r.cache.lines).toBeNull();
  });

  it('treats a throwing availability probe as unavailable', () => {
    const { r, read } = mk({ available: () => { throw new Error('x'); } });
    expect(r.refresh()).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('a failed read keeps the previous lines and their sample time, throttles, and does not fire onFresh', async () => {
    const { r, read, onFresh, advance } = mk();
    await r.refresh();
    advance(300_000);
    read.mockResolvedValueOnce({ limits: [], limitsError: 'Codex app server is unavailable.' });
    await expect(r.refresh()).resolves.toBe(false);
    expect(r.cache.lines).toEqual(codex(2));
    // as_of stays the time the lines were measured...
    expect(r.cache.fetchedAt).toBe(1_000_000);
    expect(buildLimits(null, r.cache).as_of).toBe(1_000_000);
    // ...while the failed attempt still counts for the throttle.
    expect(r.refresh()).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
    expect(onFresh).toHaveBeenCalledTimes(1);
    advance(300_000);
    read.mockRejectedValueOnce(new Error('boom'));
    await expect(r.refresh()).resolves.toBe(false);
    expect(r.cache.lines).toEqual(codex(2));
  });

  it('an onFresh throw does not poison the cache', async () => {
    const { r } = mk({ onFresh: () => { throw new Error('publish failed'); } });
    await expect(r.refresh()).resolves.toBe(true);
    expect(r.cache.lines).toEqual(codex(2));
    expect(r.cache.inflight).toBeNull();
  });
});

describe('createCodexLimitsRefresher: account and force', () => {
  const mk = (reads) => {
    let t = 1_000_000;
    const read = vi.fn(async () => reads.shift());
    const r = createCodexLimitsRefresher({ read, available: () => true, refreshMs: 300_000, now: () => t });
    return { r, read, advance: (ms) => { t += ms; } };
  };
  const alice = { id: 'acct-a', email: 'alice@example.com', plan: 'pro' };
  const bob = { id: 'acct-b', email: 'bob@example.com', plan: 'plus' };

  it('keeps the Codex login the lines were read under', async () => {
    const { r } = mk([{ limits: codex(1), account: alice }]);
    await r.refresh();
    expect(r.cache.account).toEqual(alice);
  });

  it('drops the previous login\'s lines when a read names another login but returns no limits', async () => {
    const { r, advance } = mk([{ limits: codex(1), account: alice }, { limits: [], limitsError: 'x', account: bob }]);
    await r.refresh();
    advance(300_000);
    await expect(r.refresh()).resolves.toBe(false);
    expect(r.cache.lines).toBeNull();
    expect(r.cache.account).toEqual(bob);
    expect(buildLimits(null, r.cache)).toBeNull();
  });

  it('a failed read of the same login keeps its lines', async () => {
    const { r, advance } = mk([{ limits: codex(1), account: alice }, { limits: [], limitsError: 'x', account: alice }]);
    await r.refresh();
    advance(300_000);
    await r.refresh();
    expect(r.cache.lines).toEqual(codex(1));
  });

  it('force skips the throttle but not the in-flight dedupe', async () => {
    const { r, read } = mk([{ limits: codex(1) }, { limits: codex(2) }]);
    await r.refresh();
    expect(r.refresh()).toBeNull();
    const a = r.refresh({ force: true });
    expect(r.refresh({ force: true })).toBe(a);
    await a;
    expect(read).toHaveBeenCalledTimes(2);
    expect(r.cache.lines).toEqual(codex(2));
  });
});

describe('accountKey / reconcileLimitsIdentity', () => {
  it('compares logins case-insensitively on id, email and org', () => {
    expect(accountKey({ email: 'Alice@Example.com' })).toBe(accountKey({ email: 'alice@example.com' }));
    expect(accountKey({ email: 'alice@example.com', org_id: 'o1' })).not.toBe(accountKey({ email: 'alice@example.com', org_id: 'o2' }));
    expect(accountKey(null)).toBe('');
  });

  const filled = (identity) => ({
    lines: claude(1), fetchedAt: 10, okAt: 10, attemptedAt: 10, identityKey: accountKey(identity),
  });

  it('keeps the lines while the login is unchanged', () => {
    const cache = filled({ email: 'alice@example.com' });
    expect(reconcileLimitsIdentity(cache, { email: 'alice@example.com' })).toBe(false);
    expect(cache.lines).toEqual(claude(1));
  });

  it('drops the lines and the throttle after a re-login, so the box reports no Claude reading until a fresh one', () => {
    const cache = filled({ email: 'alice@example.com' });
    expect(reconcileLimitsIdentity(cache, { email: 'bob@example.com' })).toBe(true);
    expect(cache).toMatchObject({ lines: null, fetchedAt: 0, okAt: 0, attemptedAt: 0, identityKey: undefined });
    expect(buildLimits(cache)).toBeNull();
  });

  it('drops them on an organisation switch and on logout', () => {
    const a = filled({ email: 'alice@example.com', org_id: 'o1' });
    expect(reconcileLimitsIdentity(a, { email: 'alice@example.com', org_id: 'o2' })).toBe(true);
    const b = filled({ email: 'alice@example.com' });
    expect(reconcileLimitsIdentity(b, null)).toBe(true);
  });

  it('leaves a never-filled cache alone', () => {
    const cache = { lines: null, fetchedAt: 0, attemptedAt: 5, identityKey: undefined };
    expect(reconcileLimitsIdentity(cache, { email: 'bob@example.com' })).toBe(false);
    expect(cache.attemptedAt).toBe(5);
  });
});

describe('Claude limits heartbeat schedule', () => {
  const MIN = 60_000;
  const now = Date.parse('2026-10-23T10:00:00.000Z');
  const week = (resetMs) => ({ id: 'week_all', label: 'Week (all models)', percent: 40, resets_at: new Date(resetMs).toISOString() });
  const base = { refreshMs: 5 * MIN, idleRefreshMs: 30 * MIN };

  it('finds the earliest weekly reset inside the window, ignoring session lines and past resets', () => {
    const lines = [
      { id: 'session', label: 'Session', percent: 1, resets_at: new Date(now + 10 * MIN).toISOString() },
      week(now + 20 * MIN),
      { ...week(now + 12 * MIN), id: 'week_fable' },
      week(now - MIN),
    ];
    expect(upcomingWeeklyReset(lines, now)).toBe(now + 12 * MIN);
    expect(upcomingWeeklyReset([week(now + 31 * MIN)], now)).toBeNull();
    expect(upcomingWeeklyReset(null, now)).toBeNull();
    expect(PRE_RESET_WINDOW_MS).toBe(30 * MIN);
  });

  it('reads an idle box on the idle cadence, a busy one on the floor', () => {
    const cache = { lines: [week(now + 3 * 24 * 60 * MIN)], attemptedAt: now - 10 * MIN, inflight: null };
    expect(claudeLimitsHeartbeatDue({ cache, now, liveSessions: 0, ...base })).toBe(false);
    expect(claudeLimitsHeartbeatDue({ cache, now, liveSessions: 1, ...base })).toBe(true);
    expect(claudeLimitsHeartbeatDue({ cache: { ...cache, attemptedAt: now - 30 * MIN }, now, ...base })).toBe(true);
  });

  it('reads a never-read box at once', () => {
    expect(claudeLimitsHeartbeatDue({ cache: { lines: null, attemptedAt: 0, inflight: null }, now, ...base })).toBe(true);
  });

  it('reads on every heartbeat past the floor in the half hour before a weekly reset, idle or not', () => {
    const cache = { lines: [week(now + 25 * MIN)], attemptedAt: now - 5 * MIN, inflight: null };
    expect(claudeLimitsHeartbeatDue({ cache, now, liveSessions: 0, ...base })).toBe(true);
    // A read that ended 4.5 min ago started about 5 min ago: the next tick may go...
    expect(claudeLimitsHeartbeatDue({ cache: { ...cache, attemptedAt: now - 4.5 * MIN }, now, ...base })).toBe(true);
    // ...but never well inside the 5-minute floor.
    expect(claudeLimitsHeartbeatDue({ cache: { ...cache, attemptedAt: now - 3 * MIN }, now, ...base })).toBe(false);
  });

  it('never starts a second read while one is in flight', () => {
    const cache = { lines: null, attemptedAt: 0, inflight: Promise.resolve(true) };
    expect(claudeLimitsHeartbeatDue({ cache, now, ...base })).toBe(false);
  });

  it('parses LIMITS_IDLE_REFRESH_MS, never below the floor', () => {
    expect(idleLimitsRefreshMs({}, 5 * MIN)).toBe(DEFAULT_IDLE_LIMITS_REFRESH_MS);
    expect(idleLimitsRefreshMs({ LIMITS_IDLE_REFRESH_MS: '600000' }, 5 * MIN)).toBe(600_000);
    expect(idleLimitsRefreshMs({ LIMITS_IDLE_REFRESH_MS: '1000' }, 5 * MIN)).toBe(5 * MIN);
    expect(idleLimitsRefreshMs({ LIMITS_IDLE_REFRESH_MS: 'soon' }, 5 * MIN)).toBe(DEFAULT_IDLE_LIMITS_REFRESH_MS);
  });

  it('parses SHUTDOWN_LIMITS_WAIT_MS (0 turns it off, capped at a minute)', () => {
    expect(shutdownLimitsWaitMs({})).toBe(DEFAULT_SHUTDOWN_LIMITS_WAIT_MS);
    expect(shutdownLimitsWaitMs({ SHUTDOWN_LIMITS_WAIT_MS: '0' })).toBe(0);
    expect(shutdownLimitsWaitMs({ SHUTDOWN_LIMITS_WAIT_MS: '999999' })).toBe(60_000);
    expect(shutdownLimitsWaitMs({ SHUTDOWN_LIMITS_WAIT_MS: '-1' })).toBe(DEFAULT_SHUTDOWN_LIMITS_WAIT_MS);
  });
});
