import { describe, it, expect, vi } from 'vitest';
import { buildLimits } from '../lib/spawn-capacity.js';
import {
  createCodexLimitsRefresher, isWireLimitLine, BOX_LIMIT_LINES_MAX, BOX_STATUS_REPUBLISH_MS,
  accountKey, reconcileLimitsIdentity, upcomingWeeklyReset, claudeLimitsHeartbeatDue,
  shutdownLimitsWaitMs, PRE_RESET_WINDOW_MS, PRE_RESET_RECENT_ACTIVITY_MS, DEFAULT_SHUTDOWN_LIMITS_WAIT_MS, SHUTDOWN_LIMITS_WAIT_MAX_MS,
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

  it('delivers failed readings and unavailability to the health observer', async () => {
    let available = true;
    const onReading = vi.fn();
    const { r, read, onFresh } = mk({ available: () => available, onReading });
    const failed = { limits: [], limitsError: 'unavailable', limitsAuth: 'expired' };
    read.mockResolvedValueOnce(failed);
    await expect(r.refresh()).resolves.toBe(false);
    expect(onReading).toHaveBeenCalledWith(failed);
    expect(onFresh).not.toHaveBeenCalled();
    available = false;
    expect(r.refresh()).toBeNull();
    expect(onReading).toHaveBeenLastCalledWith(null);
  });

  it('passes force on to read, so a forced refresh bypasses the reader cache too', async () => {
    const { r, read, advance } = mk();
    await r.refresh();
    expect(read).toHaveBeenLastCalledWith({ force: false });
    advance(1);
    await r.refresh({ force: true });
    expect(read).toHaveBeenLastCalledWith({ force: true });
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
  it('a forced refresh behind an unforced read in flight makes its own forced read', async () => {
    // Shutdown order: a stale Claude reading starts an unforced Codex refresh,
    // then the shutdown asks for a forced one. Sharing the unforced read would
    // return the reader's cached failure.
    const { r, read } = mk([{ limitsError: 'cached failure' }, { limits: codex(2) }]);
    const unforced = r.refresh();
    const forced = r.refresh({ force: true });
    await expect(unforced).resolves.toBe(false);
    await expect(forced).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith({ force: true });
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

  const base = { refreshMs: 5 * MIN };

  it('never reads an idle box, however old its reading', () => {
    const cache = { lines: [week(now + 3 * 24 * 60 * MIN)], attemptedAt: now - 24 * 60 * MIN, inflight: null };
    expect(claudeLimitsHeartbeatDue({ cache, now, liveSessions: 0, ...base })).toBe(false);
    expect(claudeLimitsHeartbeatDue({ cache: { lines: null, attemptedAt: 0, inflight: null }, now, ...base })).toBe(false);
    // Recent activity alone is not a reason, away from a reset.
    expect(claudeLimitsHeartbeatDue({ cache, now, liveSessions: 0, lastActiveAt: now - 10 * MIN, ...base })).toBe(false);
  });

  it('falls back after 30 minutes without a stream reading or /usage attempt', () => {
    const cache = { lines: [week(now + 3 * 24 * 60 * MIN)], attemptedAt: now - 31 * MIN, inflight: null };
    expect(claudeLimitsHeartbeatDue({ cache, now, liveSessions: 1, ...base })).toBe(true);
    expect(claudeLimitsHeartbeatDue({ cache: { ...cache, streamAt: now - 29 * MIN }, now, liveSessions: 1, ...base })).toBe(false);
    expect(claudeLimitsHeartbeatDue({ cache: { ...cache, streamAt: now - 30 * MIN }, now, liveSessions: 1, ...base })).toBe(true);
    expect(claudeLimitsHeartbeatDue({ cache: { ...cache, attemptedAt: now - 10 * MIN }, now, liveSessions: 1, ...base })).toBe(false);
  });

  it('re-reads a per-model week every 30 minutes even while the stream is fresh', () => {
    const far = now + 3 * 24 * 60 * MIN;
    const all = { ...week(far), id: 'week_all' };
    const fable = { ...week(far), id: 'week_fable' };
    const busy = { lines: [all, fable], streamAt: now - MIN, attemptedAt: now - 31 * MIN, okAt: now - 31 * MIN, inflight: null };
    expect(claudeLimitsHeartbeatDue({ cache: busy, now, liveSessions: 1, ...base })).toBe(true);
    // A failed read does not count as a reading: try again past the floor.
    expect(claudeLimitsHeartbeatDue({ cache: { ...busy, attemptedAt: now - 6 * MIN }, now, liveSessions: 1, ...base })).toBe(true);
    expect(claudeLimitsHeartbeatDue({ cache: { ...busy, attemptedAt: now - 3 * MIN }, now, liveSessions: 1, ...base })).toBe(false);
    // A recent read, no per-model row, or an idle box: nothing to do.
    expect(claudeLimitsHeartbeatDue({ cache: { ...busy, attemptedAt: now - 29 * MIN, okAt: now - 29 * MIN }, now, liveSessions: 1, ...base })).toBe(false);
    expect(claudeLimitsHeartbeatDue({ cache: { ...busy, lines: [all] }, now, liveSessions: 1, ...base })).toBe(false);
    expect(claudeLimitsHeartbeatDue({ cache: busy, now, liveSessions: 0, ...base })).toBe(false);
  });

  it('reads just before a weekly reset only on a box used in the last hour', () => {
    const cache = { lines: [week(now + 25 * MIN)], attemptedAt: now - 5 * MIN, inflight: null };
    expect(PRE_RESET_RECENT_ACTIVITY_MS).toBe(60 * MIN);
    expect(claudeLimitsHeartbeatDue({ cache, now, liveSessions: 0, lastActiveAt: now - 50 * MIN, ...base })).toBe(true);
    expect(claudeLimitsHeartbeatDue({ cache, now, liveSessions: 0, lastActiveAt: now - 61 * MIN, ...base })).toBe(false);
    expect(claudeLimitsHeartbeatDue({ cache, now, liveSessions: 0, ...base })).toBe(false);
    // ...and never inside the floor.
    expect(claudeLimitsHeartbeatDue({ cache: { ...cache, attemptedAt: now - 3 * MIN }, now, lastActiveAt: now, ...base })).toBe(false);
  });

  it('never starts a second read while one is in flight', () => {
    const cache = { lines: null, attemptedAt: 0, inflight: Promise.resolve(true) };
    expect(claudeLimitsHeartbeatDue({ cache, now, liveSessions: 1, ...base })).toBe(false);
  });

  it('parses SHUTDOWN_LIMITS_WAIT_MS (0 turns it off, capped at 8 s)', () => {
    expect(DEFAULT_SHUTDOWN_LIMITS_WAIT_MS).toBe(8_000);
    expect(shutdownLimitsWaitMs({})).toBe(DEFAULT_SHUTDOWN_LIMITS_WAIT_MS);
    expect(shutdownLimitsWaitMs({ SHUTDOWN_LIMITS_WAIT_MS: '0' })).toBe(0);
    expect(shutdownLimitsWaitMs({ SHUTDOWN_LIMITS_WAIT_MS: '3000' })).toBe(3000);
    expect(shutdownLimitsWaitMs({ SHUTDOWN_LIMITS_WAIT_MS: '999999' })).toBe(SHUTDOWN_LIMITS_WAIT_MAX_MS);
    expect(shutdownLimitsWaitMs({ SHUTDOWN_LIMITS_WAIT_MS: '-1' })).toBe(DEFAULT_SHUTDOWN_LIMITS_WAIT_MS);
  });

  it('never waits on a restart, and a stop waits well inside restart.ps1 and launchd windows', () => {
    // restart.ps1's POST /shutdown ('http'), a self-restart onto new code and a
    // restart before the heap runs out ('heap'):
    // no wait at all, whatever the env asks for.
    for (const signal of ['http', 'code-update', 'heap']) {
      expect(shutdownLimitsWaitMs({}, signal)).toBe(0);
      expect(shutdownLimitsWaitMs({ SHUTDOWN_LIMITS_WAIT_MS: '60000' }, signal)).toBe(0);
    }
    // A SIGTERM may be a deploy restart: bounded by the cap, under the 20 s
    // restart.ps1 and launchd give before a forced kill.
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGBREAK', null]) {
      expect(shutdownLimitsWaitMs({ SHUTDOWN_LIMITS_WAIT_MS: '60000' }, signal)).toBe(SHUTDOWN_LIMITS_WAIT_MAX_MS);
    }
    expect(SHUTDOWN_LIMITS_WAIT_MAX_MS).toBeLessThanOrEqual(10_000);
  });
});
