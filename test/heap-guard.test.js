import { describe, it, expect } from 'vitest';
import { createHeapGuard, parsePct, DEFAULT_SOFT_SUSTAIN_MS, DEFAULT_HARD_SUSTAIN_MS, DEFAULT_LOG_EVERY_MS } from '../lib/heap-guard.js';

const MB = 1024 * 1024;
const LIMIT = 1500 * MB;

function harness({ busy = 0, ...opts } = {}) {
  const state = { t: 0, pct: 10, busy, restarts: [], logs: [], warns: [] };
  const guard = createHeapGuard({
    heapStats: () => ({ used_heap_size: (state.pct / 100) * LIMIT, heap_size_limit: LIMIT }),
    now: () => state.t,
    busySessions: () => state.busy,
    census: () => 'sessions 3 (1 live)',
    restart: (info) => state.restarts.push(info),
    log: (m) => state.logs.push(m),
    warn: (m) => state.warns.push(m),
    ...opts,
  });
  // Advance the clock and sample at a fixed cadence, like the bridge's timer.
  state.run = (ms, step = 30_000) => {
    const results = [];
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
      state.t += step;
      results.push(guard.tick());
    }
    return results;
  };
  state.guard = guard;
  return state;
}

describe('heap guard', () => {
  it('does nothing while the heap is comfortable, and logs a [heap] line with the census', () => {
    const h = harness();
    h.run(DEFAULT_LOG_EVERY_MS * 3);
    expect(h.restarts).toEqual([]);
    expect(h.logs[0]).toBe('[heap] 150 MB of 1500 MB in use (10%); sessions 3 (1 live)');
    // One line at the first sample, then one per hour.
    expect(h.logs.length).toBe(3);
  });

  it('logs again whenever usage crosses another tenth of the limit', () => {
    const h = harness();
    h.run(30_000);
    h.pct = 34;
    h.run(30_000);
    h.pct = 41;
    h.run(30_000);
    h.pct = 44;
    h.run(30_000);
    expect(h.logs.map(l => l.match(/\((\d+)%\)/)[1])).toEqual(['10', '34', '41']);
  });

  it('ignores a short spike over the soft line (garbage the next collection frees)', () => {
    const h = harness();
    h.pct = 80;
    h.run(DEFAULT_SOFT_SUSTAIN_MS - 60_000);
    h.pct = 40;
    h.run(60_000);
    h.pct = 80;
    h.run(DEFAULT_SOFT_SUSTAIN_MS - 60_000);
    expect(h.restarts).toEqual([]);
  });

  it('restarts once usage has stayed over the soft line and no session holds work', () => {
    const h = harness();
    h.pct = 78;
    const results = h.run(DEFAULT_SOFT_SUSTAIN_MS + 30_000);
    expect(results).toContain('soft');
    expect(h.restarts).toEqual([{ pct: 78, usedMb: 1170, limitMb: 1500, forced: false, busy: 0 }]);
    expect(h.warns.at(-1)).toMatch(/over 75% for \d+s: restarting while no session holds work/);
  });

  it('waits for running work over the soft line, warning once an hour, then restarts when it ends', () => {
    const h = harness({ busy: 2 });
    h.pct = 80;
    const results = h.run(DEFAULT_SOFT_SUSTAIN_MS + DEFAULT_LOG_EVERY_MS + 60_000);
    expect(results.at(-1)).toBe('waiting');
    expect(h.restarts).toEqual([]);
    expect(h.warns.length).toBe(2);
    expect(h.warns[0]).toMatch(/will restart once no session holds work \(2 do now\); at 90% it restarts anyway/);
    h.busy = 0;
    h.run(30_000);
    expect(h.restarts).toEqual([{ pct: 80, usedMb: 1200, limitMb: 1500, forced: false, busy: 0 }]);
  });

  it('restarts at once, running work or not, once usage has stayed over the hard line', () => {
    const h = harness({ busy: 1 });
    h.pct = 93;
    const results = h.run(DEFAULT_HARD_SUSTAIN_MS + 30_000);
    expect(results).toContain('hard');
    expect(h.restarts).toEqual([{ pct: 93, usedMb: 1395, limitMb: 1500, forced: true, busy: 1 }]);
    expect(h.warns.at(-1)).toMatch(/over 90% for \d+s: restarting now \(1 session\(s\) holding work are cut off\)/);
  });

  it('compares the exact share with the lines, so 89.6% is under a 90% line', () => {
    const h = harness({ busy: 1 });
    h.pct = 89.6;
    expect(h.run(DEFAULT_HARD_SUSTAIN_MS * 5)).not.toContain('hard');
    expect(h.restarts).toEqual([]);
    expect(h.logs.at(-1)).toMatch(/\(90%\)/);

    const s = harness();
    s.pct = 74.6;
    expect(s.run(DEFAULT_SOFT_SUSTAIN_MS * 2)).not.toContain('soft');
    expect(s.restarts).toEqual([]);
  });

  it('restarts only once, however many samples follow', () => {
    const h = harness();
    h.pct = 95;
    h.run(10 * 60_000);
    expect(h.restarts.length).toBe(1);
  });

  it('keeps the hard line at or above the soft line', () => {
    const h = harness({ softPct: 80, hardPct: 60, busy: 1 });
    h.pct = 70;
    h.run(30 * 60_000);
    expect(h.restarts).toEqual([]);
  });

  it('skips a sample with no heap limit', () => {
    const restarts = [];
    const guard = createHeapGuard({ heapStats: () => ({}), restart: (i) => restarts.push(i) });
    expect(guard.tick()).toBeNull();
    expect(restarts).toEqual([]);
  });

  it('needs heapStats and restart', () => {
    expect(() => createHeapGuard({ restart: () => {} })).toThrow(/heapStats/);
    expect(() => createHeapGuard({ heapStats: () => ({}) })).toThrow(/restart/);
  });

  it('parses percentage settings', () => {
    expect(parsePct('80', 75)).toBe(80);
    expect(parsePct(' 60 ', 75)).toBe(60);
    for (const bad of [undefined, '', '0', '100', '-5', '7.5', 'high']) expect(parsePct(bad, 75)).toBe(75);
  });
});
