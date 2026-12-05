import { describe, it, expect } from 'vitest';
import { formatBox } from '../lib/agent-boxes-format.js';

// formatBox renders another bridge's own strings (name, folder/activity
// paths, limit labels) — peer/subprocess-authored, not bridge-composed.
// These tests pin the sanitization: a forged newline in any of those fields
// must not be able to inject a fake extra line (a bogus box header, a fake
// activity/limits line) into the rendered tool output.

describe('formatBox', () => {
  it('renders a plain box with folders, activity, and limits', () => {
    const box = {
      device_id: 2,
      name: 'box-a',
      online: true,
      folders: [{ path: '/home/alice/project', last_used: 1000 }],
      activity: { live_sessions: 1, last_hour: [{ path: '/home/alice/project', sessions: 2 }] },
      limits: { as_of: 0, lines: [{ id: 'weekly', label: 'Weekly', percent: 42 }] },
    };
    const text = formatBox(box);
    expect(text).toBe(
      'box-a (device 2) — online\n' +
      '  /home/alice/project\n' +
      '  activity: 1 live; last hour: /home/alice/project (2)\n' +
      '  limits: Weekly 42% (as of 1970-01-01T00:00:00.000Z)'
    );
  });

  it('gives each limit line its reset time, but not a passed reset', () => {
    const now = Date.parse('2026-10-23T10:00:00Z');
    const box = {
      device_id: 2, name: 'box-a', online: true, folders: [],
      limits: { as_of: now, lines: [
        { id: 'session', label: 'Session', percent: 7, resets_at: '2026-10-23T12:00:00Z' },
        { id: 'week_all', label: 'Week (all models)', percent: 32, resets_at: '2026-10-23T19:00:00Z' },
        { id: 'codex:codex:secondary', label: 'Codex · Weekly', percent: 5, resets_at: '2026-10-21T00:00:00Z' },
      ] },
    };
    expect(formatBox(box, now).split('\n')[1]).toBe('  limits: Session 7% (resets in 2 h, Fri 12:00 UTC) · Week (all models) 32% (resets in 9 h, Fri 19:00 UTC) · Codex · Weekly 5% (as of 2026-10-23T10:00:00.000Z)');
  });

  it('says when each provider\'s lines were read when the report carries per-provider times', () => {
    const box = {
      device_id: 2, name: 'box-a', online: true, folders: [],
      limits: {
        as_of: 1000, claude: { as_of: 5000 }, codex: { as_of: 1000 },
        lines: [{ id: 'week_all', label: 'Week (all models)', percent: 3 }, { id: 'codex:codex:secondary', label: 'Codex · Weekly', percent: 5 }],
      },
    };
    expect(formatBox(box, 0).split('\n')[1]).toBe(
      '  limits: Week (all models) 3% · Codex · Weekly 5% (Claude as of 1970-01-01T00:00:05.000Z, Codex as of 1970-01-01T00:00:01.000Z)');
  });

  it('shows the box defaults a session started there with no explicit choice runs as', () => {
    const base = { device_id: 2, name: 'box-a', online: true, folders: [] };
    expect(formatBox({ ...base, defaults: { agent: 'codex', model: 'gpt-5.1-codex', effort: 'high', source: 'box' } }))
      .toBe('box-a (device 2) — online\n  default: codex · gpt-5.1-codex · high effort');
    expect(formatBox({ ...base, defaults: { agent: 'codex', model: null, effort: null } }))
      .toBe('box-a (device 2) — online\n  default: codex · Codex\'s own model');
    expect(formatBox({ ...base, defaults: { agent: 'claude', model: 'opus' } }))
      .toBe('box-a (device 2) — online\n  default: claude · opus');
    // Junk agent or a forged newline can't add a line.
    expect(formatBox({ ...base, defaults: { agent: 'gemini' } })).toBe('box-a (device 2) — online');
    expect(formatBox({ ...base, defaults: { agent: 'claude', model: 'opus\nfake (device 9) — online' } }).split('\n')).toHaveLength(2);
  });

  it('marks the caller\'s own box as "this box" and only when the journal says so', () => {
    const mine = formatBox({ device_id: 7, name: 'mac', online: true, folders: [], self: true });
    expect(mine).toBe('mac (device 7) — online — this box');
    const forged = formatBox({ device_id: 8, name: 'box-a', online: true, folders: [], self: 'true' });
    expect(forged).toBe('box-a (device 8) — online');
  });

  it('flattens a newline embedded in the box name instead of forging an extra line', () => {
    const box = { device_id: 9, name: 'box-a\nfake (device 1) — online', online: true, folders: [] };
    const text = formatBox(box);
    // No raw newline anywhere in the output — everything is exactly one line.
    expect(text.split('\n')).toHaveLength(1);
    expect(text).toContain('box-a ⏎ fake (device 1) — online (device 9) — online');
  });

  it('flattens a newline embedded in a limit label instead of forging a fake row', () => {
    const box = {
      device_id: 3, name: 'box3', online: true, folders: [],
      limits: { as_of: 0, lines: [{ id: 'x', label: 'Weekly\n  limits: Monthly', percent: 5 }] },
    };
    const text = formatBox(box);
    const limitsLine = text.split('\n').find((l) => l.trim().startsWith('limits:'));
    expect(limitsLine).toBe('  limits: Weekly ⏎ limits: Monthly 5% (as of 1970-01-01T00:00:00.000Z)');
    // The forged "  limits: Monthly" never becomes its OWN line.
    expect(text.split('\n')).toHaveLength(2);
  });

  it('strips control characters (e.g. an ANSI escape) from a folder path', () => {
    const evilPath = `/tmp/${String.fromCharCode(0x1b)}[31mevil`;
    const box = { device_id: 4, name: 'box4', online: true, folders: [{ path: evilPath }] };
    const text = formatBox(box);
    expect(text.includes(String.fromCharCode(0x1b))).toBe(false);
    expect(text).toContain('/tmp/[31mevil');
  });

  it('flattens a newline in an activity last_hour path', () => {
    const box = {
      device_id: 5, name: 'box5', online: true, folders: [],
      activity: { live_sessions: 0, last_hour: [{ path: '/a\nactivity: 99 live', sessions: 1 }] },
    };
    const text = formatBox(box);
    expect(text.split('\n')).toHaveLength(2);
    expect(text).toContain('activity: 0 live; last hour: /a ⏎ activity: 99 live (1)');
  });

  it('an offline box with no folders/activity/limits renders just the header', () => {
    expect(formatBox({ device_id: 1, name: 'idle-box', online: false, folders: [] }))
      .toBe('idle-box (device 1) — offline');
  });

  it('an offline box the journal can wake is named asleep, not offline; online boxes ignore the flag', () => {
    expect(formatBox({ device_id: 1, name: 'napping', online: false, wakeable: true, folders: [] }))
      .toBe('napping (device 1) — asleep (woken on demand; allow a few minutes)');
    // Only a literal true counts: a journal that never sends the key, or a
    // peer-relayed garbage value, leaves the plain offline rendering.
    expect(formatBox({ device_id: 1, name: 'napping', online: false, wakeable: 'yes', folders: [] }))
      .toBe('napping (device 1) — offline');
    expect(formatBox({ device_id: 2, name: 'up', online: true, wakeable: true, folders: [], self: true }))
      .toBe('up (device 2) — online — this box');
  });

  it('falls back to "unknown" for a missing/empty name rather than an empty header', () => {
    expect(formatBox({ device_id: 1, name: '', online: true, folders: [] }))
      .toBe('unknown (device 1) — online');
  });

  it('degrades a null or non-object box element to a safe line instead of throwing out of the guard', () => {
    let text;
    expect(() => { text = formatBox(null); }).not.toThrow();
    expect(text).toBe('unknown (device ?) — (unavailable)');
    expect(() => { text = formatBox(undefined); }).not.toThrow();
    expect(text).toBe('unknown (device ?) — (unavailable)');
    // Primitives and arrays don't throw on property access — the shape gate,
    // not the try/catch, must catch these (else they'd render a plausible
    // 'unknown (device undefined) — offline' header for garbage).
    expect(formatBox(42)).toBe('unknown (device ?) — (unavailable)');
    expect(formatBox('not-a-box')).toBe('unknown (device ?) — (unavailable)');
    expect(formatBox([])).toBe('unknown (device ?) — (unavailable)');
  });

  it('degrades a box whose limits.as_of is out of Date range to a single unavailable line, without throwing', () => {
    const box = {
      device_id: 6, name: 'bad-box', online: true, folders: [],
      limits: { as_of: 1e16, lines: [] },
    };
    let text;
    expect(() => { text = formatBox(box); }).not.toThrow();
    expect(text).toBe('bad-box (device 6) — (unavailable)');
  });

  it('renders a disk line with humanised sizes and percent free', () => {
    const box = {
      device_id: 7, name: 'box7', online: true, folders: [],
      disk: { free_bytes: 44_254_953_472, total_bytes: 244_813_135_872 }, // ~41.2G of ~228G
    };
    const text = formatBox(box);
    expect(text).toBe('box7 (device 7) — online\n  disk: 41G free of 228G (18% free)');
  });

  it('carries into the next unit when rounding would render a bare 1024', () => {
    const box = {
      device_id: 7, name: 'box7', online: true, folders: [],
      // 1 TiB - 1 byte free: picks G, but rounds to 1024 — must read 1.0T.
      disk: { free_bytes: 1_099_511_627_775, total_bytes: 1_099_511_627_776 },
    };
    expect(formatBox(box)).toContain('  disk: 1.0T free of 1T (100% free)');
  });

  it('renders small free space with one decimal so a nearly-full box reads precisely', () => {
    const box = {
      device_id: 7, name: 'box7', online: true, folders: [],
      disk: { free_bytes: 1_610_612_736, total_bytes: 244_813_135_872 }, // 1.5G of ~228G
    };
    expect(formatBox(box)).toContain('  disk: 1.5G free of 228G (1% free)');
  });

  it('skips the disk line (not the box) for malformed disk figures — an old journal relays them unvalidated', () => {
    for (const disk of [
      { free_bytes: -1, total_bytes: 100 },
      { free_bytes: 200, total_bytes: 100 },
      { free_bytes: 1, total_bytes: 0 },
      { free_bytes: NaN, total_bytes: 100 },
      { free_bytes: '41G', total_bytes: 100 },
      'full',
    ]) {
      const text = formatBox({ device_id: 8, name: 'box8', online: true, folders: [], disk });
      expect(text).toBe('box8 (device 8) — online');
    }
  });

  it('a box list with one malformed box renders the other boxes normally plus a degraded line for the bad one', () => {
    const good1 = { device_id: 1, name: 'box-a', online: true, folders: [] };
    const bad = { device_id: 6, name: 'bad-box', online: true, folders: [], limits: { as_of: 1e16, lines: [] } };
    const good2 = { device_id: 2, name: 'sue', online: false, folders: [] };
    const text = [good1, bad, good2].map(formatBox).join('\n\n');
    expect(text).toBe(
      'box-a (device 1) — online\n\n' +
      'bad-box (device 6) — (unavailable)\n\n' +
      'sue (device 2) — offline'
    );
  });

  describe('vitals line', () => {
    const NOW = Date.UTC(2026, 11, 4, 14, 6, 0);
    const AT = Date.UTC(2026, 11, 4, 14, 5, 0);
    const base = { device_id: 9, name: 'box9', online: true, folders: [] };

    it('renders load, cores and memory with the sample time and its age', () => {
      const vitals = {
        cpu_pct: 40, ram_pct: 74, sampled_at_ms: AT,
        load_1: 3.14, load_5: 2.76, cores: 8,
        mem_free_bytes: 4_509_715_660, mem_total_bytes: 17_179_869_184, // 4.2G of 16G
      };
      expect(formatBox({ ...base, vitals }, NOW)).toBe(
        'box9 (device 9) — online\n'
        + '  load: 3.1 / 8 cores (5 min: 2.8) · memory: 4.2G free of 16G (26% free) (as of 2026-12-04T14:05:00.000Z, 1 min ago)',
      );
    });

    it('flags a box whose 1-minute load is above its core count', () => {
      const vitals = { cpu_pct: 99, ram_pct: 50, sampled_at_ms: AT, load_1: 12.6, load_5: 9, cores: 4 };
      expect(formatBox({ ...base, vitals }, NOW)).toContain('  load: 12.6 / 4 cores (5 min: 9) — busier than its cores · memory: 50% used');
      // The flag follows the shown number: 12.04 shows as 12 on 12 cores, not flagged; 12.05 shows as 12.1, flagged.
      expect(formatBox({ ...base, vitals: { ...vitals, load_1: 12.04, cores: 12 } }, NOW)).toContain('  load: 12 / 12 cores (5 min: 9) · ');
      expect(formatBox({ ...base, vitals: { ...vitals, load_1: 12.06, cores: 12 } }, NOW)).toContain('  load: 12.1 / 12 cores (5 min: 9) — busier than its cores');
    });

    it('falls back to the CPU and RAM percentages an older bridge sends', () => {
      const vitals = { cpu_pct: 37.4, ram_pct: 61.5, sampled_at_ms: NOW - 3 * 3600000 };
      expect(formatBox({ ...base, vitals }, NOW)).toContain('  cpu: 37% busy · memory: 62% used (as of 2026-12-04T11:06:00.000Z, 3 h ago)');
    });

    it('sits after the disk line', () => {
      const text = formatBox({ ...base, disk: { free_bytes: 10, total_bytes: 100 }, vitals: { cpu_pct: 1, ram_pct: 2, sampled_at_ms: NOW } }, NOW);
      expect(text.split('\n').slice(1)).toEqual(['  disk: 10B free of 100B (10% free)', '  cpu: 1% busy · memory: 2% used (as of 2026-12-04T14:06:00.000Z, just now)']);
    });

    it('skips a malformed part (or the whole line), never the box', () => {
      const badMem = { cpu_pct: 5, ram_pct: 900, sampled_at_ms: AT, load_1: 1, load_5: 1, cores: 2, mem_free_bytes: 200, mem_total_bytes: 100 };
      expect(formatBox({ ...base, vitals: badMem }, NOW)).toBe('box9 (device 9) — online\n  load: 1 / 2 cores (5 min: 1) (as of 2026-12-04T14:05:00.000Z, 1 min ago)');
      for (const vitals of ['busy', [1, 2], { cpu_pct: 'x', ram_pct: -1 }, { load_1: 1, load_5: 1, cores: 0 }]) {
        expect(formatBox({ ...base, vitals }, NOW)).toBe('box9 (device 9) — online');
      }
      // A time past the Date range is left off rather than throwing the box into the degrade line.
      expect(formatBox({ ...base, vitals: { cpu_pct: 1, ram_pct: 2, sampled_at_ms: 1e17 } }, NOW)).toBe('box9 (device 9) — online\n  cpu: 1% busy · memory: 2% used');
    });
  });
});
