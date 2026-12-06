import { describe, expect, it, vi } from 'vitest';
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
