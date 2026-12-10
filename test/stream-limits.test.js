import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createRateLimitParser, mergeStreamLimits, mergeUsageReading, parseUsageLimits } from '../lib/usage-limits.js';
import { createStreamStatusDebouncer, codexStreamFresh } from '../lib/box-status.js';
import { parseCodexTelemetry } from '../lib/codex-telemetry.js';
import { codexLimitLines } from '../lib/codex-account.js';

const event = windows => ({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: windows } });
describe('stream limits', () => {
  it('maps known windows, integer percentages and exact epoch seconds; logs unknown once', () => {
    const debug = vi.fn();
    const parse = createRateLimitParser(debug);
    const reading = event({ seven_day: { utilization: .11, resetsAt: 1797066017 }, five_hour: { utilization: .31 }, other: {} });
    expect(parse(reading)).toMatchObject([
      { id: 'week_all', percent: 11, resets_at: new Date(1797066017000).toISOString() },
      { id: 'session', percent: 31 },
    ]);
    parse(reading);
    expect(debug).toHaveBeenCalledTimes(1);
  });

  it('ignores missing and odd fields and preserves values on partial updates', () => {
    const parse = createRateLimitParser();
    for (const input of [null, {}, event(null), event([]), event('bad'), event({ seven_day: null, five_hour: { utilization: '0.5', resetsAt: 1e99 } })]) {
      expect(parse(input)).toEqual([]);
    }
    const old = parse(event({ seven_day: { utilization: .2, resetsAt: 1797066017 } }));
    expect(mergeStreamLimits(old, parse(event({ seven_day: { utilization: null, resetsAt: 1797066020 } })))).toMatchObject([
      { percent: 20, resets_at: new Date(1797066020000).toISOString() },
    ]);
  });

  it('retains /usage model weeks and keeps newer stream windows in a racing read', () => {
    const parse = createRateLimitParser();
    const usage = parseUsageLimits('Current week (all models): 10% used\nCurrent week (Fable): 3% used').lines;
    const lines = mergeStreamLimits(usage, parse(event({ seven_day: { utilization: .2, resetsAt: 1797066017 } })));
    expect(lines).toMatchObject([{ id: 'week_all', percent: 20 }, { id: 'week_fable', percent: 3 }]);
    expect(mergeUsageReading({ lines, streamAt: 100 }, usage, 90)).toEqual(lines);
  });

  it('keeps a racing read\'s values for fields the stream did not touch', () => {
    const parse = createRateLimitParser();
    const reset = new Date(1797066017000).toISOString();
    const before = parseUsageLimits('Current session: 10% used\nCurrent week (all models): 10% used').lines;
    // During the read, the stream updates only week_all's percent.
    const lines = mergeStreamLimits(before, parse(event({ seven_day: { utilization: .25 } })));
    const cache = { lines, streamAt: 100, streamFieldAt: { 'week_all:percent': 100 } };
    const read = parseUsageLimits('Current session: 30% used\nCurrent week (all models): 20% used').lines;
    expect(mergeUsageReading(cache, read, 90)).toMatchObject([{ id: 'session', percent: 30 }, { id: 'week_all', percent: 25 }]);
    // A reset-only patch keeps its exact reset but not an old percentage.
    const resetOnly = mergeStreamLimits(before, parse(event({ seven_day: { resetsAt: 1797066017 } })));
    const merged = mergeUsageReading({ lines: resetOnly, streamAt: 100, streamFieldAt: { 'week_all:resets_at': 100 } }, read, 90);
    expect(merged).toMatchObject([{ id: 'session', percent: 30 }, { id: 'week_all', percent: 20, resets_at: reset }]);
    // Only reset-only patches so far (streamAt still 0): a read rounded to the
    // minute keeps the exact stream reset.
    const rounded = parseUsageLimits('Current week (all models): 20% used').lines.map(l => ({ ...l, resets_at: new Date(1797066000000).toISOString() }));
    const early = mergeUsageReading({ lines: resetOnly, streamAt: 0, streamFieldAt: { 'week_all:resets_at': 50 } }, rounded, 90);
    expect(early).toMatchObject([{ id: 'week_all', percent: 20, resets_at: reset }]);
  });

  it('lets only a measured percentage renew the reading time', () => {
    const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const start = source.indexOf('function receiveClaudeLimits(');
    const cache = { streamAt: 5, fetchedAt: 5, streamFieldAt: {}, lines: parseUsageLimits('Current session: 10% used').lines };
    const changed = vi.fn();
    const receive = runInNewContext(`(${source.slice(start, source.indexOf('\n}\n', start) + 2)})`, {
      JOURNAL_ENABLED: true, parseRateLimitEvent: createRateLimitParser(), syncClaudeIdentity() {}, mergeStreamLimits,
      usageLimitsCache: cache, accountKey: x => x, getAccountIdentity: () => 'account', streamLimitsStatus: { changed }, Date,
    });
    receive(event({ five_hour: { resetsAt: 1797066017 } }));
    expect(cache.lines).toMatchObject([{ id: 'session', percent: 10, resets_at: new Date(1797066017000).toISOString() }]);
    expect(cache).toMatchObject({ streamAt: 5, fetchedAt: 5 });
    expect(cache.streamFieldAt['session:resets_at']).toBeGreaterThan(5);
    expect(cache.streamFieldAt['session:percent']).toBeUndefined();
    receive(event({ five_hour: { utilization: .4 } }));
    expect(cache.streamAt).toBeGreaterThan(5);
    expect(cache.fetchedAt).toBe(cache.streamAt);
  });

  it('converts token_count limits using the app-server line builder and actual event time', () => {
    const timestamp = '2026-12-06T10:00:00Z';
    const record = { timestamp, type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: {
      primary: { used_percent: 17.4, window_minutes: 10080, resets_at: 1797066017 },
      secondary: { used_percent: 2, window_minutes: 300, resets_at: 1797066020 },
    } } };
    const result = parseCodexTelemetry(JSON.stringify(record));
    expect(result.limits).toEqual(codexLimitLines({ rateLimits: {
      primary: { usedPercent: 17.4, windowDurationMins: 10080, resetsAt: 1797066017 },
      secondary: { usedPercent: 2, windowDurationMins: 300, resetsAt: 1797066020 },
    } }));
    expect(result.limitsAt).toBe(Date.parse(timestamp));
    expect(codexStreamFresh({ streamAt: result.limitsAt }, result.limitsAt + 299999)).toBe(true);
    expect(codexStreamFresh({ streamAt: result.limitsAt }, result.limitsAt + 300000)).toBe(false);
  });

  it('coalesces changes for 60 seconds and does not publish identical or reverted values', () => {
    vi.useFakeTimers();
    try {
      let value = 1;
      const publish = vi.fn(() => debouncer.acknowledge());
      const debouncer = createStreamStatusDebouncer({ snapshot: () => value, publish });
      debouncer.acknowledge();
      debouncer.changed();
      vi.advanceTimersByTime(60_000);
      expect(publish).not.toHaveBeenCalled();
      value = 2;
      debouncer.changed();
      vi.advanceTimersByTime(30_000);
      value = 3; debouncer.changed();
      vi.advanceTimersByTime(29_999);
      expect(publish).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(publish).toHaveBeenCalledTimes(1);
      value = 4; debouncer.changed();
      value = 3; debouncer.changed();
      vi.advanceTimersByTime(60_000);
      expect(publish).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
});

it('writes a stream reset in the same text /usage prints', async () => {
  const { usageStyleReset } = await import('../lib/usage-limits.js');
  expect(usageStyleReset(new Date('2026-12-12T09:00:00Z'), 'America/New_York')).toBe('Dec 12, 4am (America/New_York)');
  expect(usageStyleReset(new Date('2026-12-12T09:30:00Z'), 'America/New_York')).toBe('Dec 12, 4:30am (America/New_York)');
});
