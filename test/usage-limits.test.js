import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  parseUsageLimits, parseResetsAt, resetsAtMs, deriveLimitId, formatLimits,
  usageFetchTimeoutMs, DEFAULT_USAGE_FETCH_TIMEOUT_MS, USAGE_PROBE_ARGS,
} from '../lib/usage-limits.js';

// Real `claude -p "/usage" --output-format text` output (subscription account).
// Note the middot separator (·) is the literal character Claude Code emits.
const SUBSCRIPTION_SAMPLE = `You are currently using your subscription to power your Claude Code usage

Current session: 39% used · resets Jul 9, 12:59am (UTC)
Current week (all models): 66% used · resets Jul 12, 6:59pm (UTC)
Current week (Fable): 100% used · resets Jul 12, 6:59pm (UTC)

What's contributing to your limits usage?
Approximate, based on local sessions on this machine — does not include other devices or claude.ai.

Last 24h · 1732 requests · 3 sessions
  74% of your usage was at >150k context
`;

// Real output from the same command after claude switched the reset text to
// "at" + the machine's IANA zone (captured 2026-07-14 on a Europe/London
// machine, during BST = UTC+1).
const LOCAL_ZONE_SAMPLE = `You are currently using your subscription to power your Claude Code usage

Current session: 23% used · resets Jul 15 at 12:19am (Europe/London)
Current week (all models): 13% used · resets Jul 20 at 9:59pm (Europe/London)
Current week (Fable): 21% used · resets Jul 20 at 9:59pm (Europe/London)

What's contributing to your limits usage?
Approximate, based on local sessions on this machine — does not include other devices or claude.ai.
`;

describe('parseUsageLimits', () => {
  it('extracts the Current session / week headline lines', () => {
    const { ok, lines } = parseUsageLimits(SUBSCRIPTION_SAMPLE, new Date('2026-07-08T00:00:00Z'));
    expect(ok).toBe(true);
    expect(lines).toEqual([
      { id: 'session', label: 'Session', percent: 39, resets: 'Jul 9, 12:59am (UTC)', resets_at: '2026-07-09T00:59:00.000Z' },
      { id: 'week_all', label: 'Week (all models)', percent: 66, resets: 'Jul 12, 6:59pm (UTC)', resets_at: '2026-07-12T18:59:00.000Z' },
      { id: 'week_fable', label: 'Week (Fable)', percent: 100, resets: 'Jul 12, 6:59pm (UTC)', resets_at: '2026-07-12T18:59:00.000Z' },
    ]);
    // resets_at is the ISO-8601 string form; no resets_at_ms sibling (dropped as
    // redundant — clients derive the epoch via Date.parse(resets_at)).
    for (const l of lines) {
      expect(typeof l.resets_at).toBe('string');
      expect('resets_at_ms' in l).toBe(false);
    }
  });

  it('does not include the intro line or the "what\'s contributing" breakdown', () => {
    const { lines } = parseUsageLimits(SUBSCRIPTION_SAMPLE);
    expect(lines).toHaveLength(3);
    for (const l of lines) {
      expect(l.label).not.toMatch(/contributing|requests|subscription/i);
    }
  });

  it('reports ok:false with no lines when nothing matches', () => {
    const { ok, lines } = parseUsageLimits('Some unrelated output about an API key.\nNo limits here.');
    expect(ok).toBe(false);
    expect(lines).toEqual([]);
  });

  it('handles empty / nullish input without throwing', () => {
    expect(parseUsageLimits('')).toEqual({ ok: false, lines: [] });
    expect(parseUsageLimits(null)).toEqual({ ok: false, lines: [] });
    expect(parseUsageLimits(undefined)).toEqual({ ok: false, lines: [] });
  });

  it('adds resets_at (ISO) to lines when the reset text parses, with no resets_at_ms sibling', () => {
    const { lines } = parseUsageLimits(SUBSCRIPTION_SAMPLE, new Date('2026-07-08T00:00:00Z'));
    expect(lines.map((l) => l.resets_at)).toEqual([
      '2026-07-09T00:59:00.000Z',
      '2026-07-12T18:59:00.000Z',
      '2026-07-12T18:59:00.000Z',
    ]);
    // resets_at_ms was dropped as redundant; never emitted.
    for (const l of lines) expect('resets_at_ms' in l).toBe(false);
  });

  it('omits resets_at (and never emits resets_at_ms) when the reset text does not parse', () => {
    const { lines } = parseUsageLimits('Current session: 39% used · resets soon\n');
    expect(lines).toHaveLength(1);
    expect('resets_at' in lines[0]).toBe(false);
    expect('resets_at_ms' in lines[0]).toBe(false);
  });

  it('parses the "at" + local IANA zone format to UTC timestamps', () => {
    const { ok, lines } = parseUsageLimits(LOCAL_ZONE_SAMPLE, new Date('2026-07-14T22:00:00Z'));
    expect(ok).toBe(true);
    expect(lines).toEqual([
      // BST is UTC+1: 12:19am Jul 15 London = 11:19pm Jul 14 UTC.
      { id: 'session', label: 'Session', percent: 23, resets: 'Jul 15 at 12:19am (Europe/London)', resets_at: '2026-07-14T23:19:00.000Z' },
      { id: 'week_all', label: 'Week (all models)', percent: 13, resets: 'Jul 20 at 9:59pm (Europe/London)', resets_at: '2026-07-20T20:59:00.000Z' },
      { id: 'week_fable', label: 'Week (Fable)', percent: 21, resets: 'Jul 20 at 9:59pm (Europe/London)', resets_at: '2026-07-20T20:59:00.000Z' },
    ]);
  });

  it('derives a stable machine id per limit line', () => {
    const { lines } = parseUsageLimits(SUBSCRIPTION_SAMPLE, new Date('2026-07-08T00:00:00Z'));
    expect(lines.map((l) => l.id)).toEqual(['session', 'week_all', 'week_fable']);
  });

  // Real output when the Fable weekly bucket is at 0% — Claude prints that line
  // with NO "· resets …" tail. The parser must still keep it (id/label/percent)
  // and omit resets/resets_at, while the with-resets session and week-all lines
  // in the SAME parse are unchanged.
  it('parses a Fable 0%-used line that has no resets clause', () => {
    const ZERO_FABLE_SAMPLE = `Current session: 25% used · resets Jul 26, 8:59pm (America/New_York)
Current week (all models): 24% used · resets Aug 1, 4:59am (America/New_York)
Current week (Fable): 0% used
`;
    const { ok, lines } = parseUsageLimits(ZERO_FABLE_SAMPLE, new Date('2026-07-26T12:00:00Z'));
    expect(ok).toBe(true);
    expect(lines.map((l) => l.id)).toEqual(['session', 'week_all', 'week_fable']);

    // week_fable: kept, percent 0, no resets fields at all.
    const fable = lines[2];
    expect(fable).toEqual({ id: 'week_fable', label: 'Week (Fable)', percent: 0 });
    expect('resets' in fable).toBe(false);
    expect('resets_at' in fable).toBe(false);
    expect('resets_at_ms' in fable).toBe(false);

    // Regression guard: the two with-resets lines parse identically to before —
    // same percent and same resets_at the optional group must not disturb.
    expect(lines[0]).toEqual({
      id: 'session', label: 'Session', percent: 25,
      resets: 'Jul 26, 8:59pm (America/New_York)',
      resets_at: '2026-07-27T00:59:00.000Z',
    });
    expect(lines[1]).toEqual({
      id: 'week_all', label: 'Week (all models)', percent: 24,
      resets: 'Aug 1, 4:59am (America/New_York)',
      resets_at: '2026-08-01T08:59:00.000Z',
    });
  });

  it('keeps resets_at on weekly lines whose reset text names the year', () => {
    // Real /usage output, captured 2026-12-28.
    const { lines } = parseUsageLimits(
      'Current week (all models): 10% used · day 3 of 7 · resets Jan 2, 2027, 4am (America/New_York)\n'
      + 'Current week (Fable): 0% used · resets Jan 2, 2027, 4am (America/New_York)',
      new Date('2026-12-28T17:00:00Z'),
    );
    expect(lines.map(({ id, percent, resets_at }) => ({ id, percent, resets_at }))).toEqual([
      { id: 'week_all', percent: 10, resets_at: '2027-01-02T09:00:00.000Z' },
      { id: 'week_fable', percent: 0, resets_at: '2027-01-02T09:00:00.000Z' },
    ]);
  });
});

describe('resetsAtMs', () => {
  const now = new Date('2026-07-08T00:00:00Z');

  it('returns the epoch-ms number for a parseable reset', () => {
    expect(resetsAtMs('Jul 9, 12:59am (UTC)', now)).toBe(Date.parse('2026-07-09T00:59:00.000Z'));
  });

  it('parses on-the-hour text with no minutes — the weekly-line format', () => {
    // Real /usage output 2026-08-15: "Current week (all models): 32% used ·
    // resets Aug 20 at 10am (Europe/Istanbul)". Requiring ":MM" dropped
    // resets_at for every such line, so clients showed no reset date.
    const aug = new Date('2026-08-15T00:00:00Z');
    expect(resetsAtMs('Aug 20 at 10am (Europe/Istanbul)', aug))
      .toBe(Date.parse('2026-08-20T07:00:00.000Z'));
    expect(resetsAtMs('Aug 16 at 12am (UTC)', aug))
      .toBe(Date.parse('2026-08-16T00:00:00.000Z'));
    expect(resetsAtMs('Aug 16 at 12pm (UTC)', aug))
      .toBe(Date.parse('2026-08-16T12:00:00.000Z'));
    // Comma separator takes the minute-less form too.
    expect(resetsAtMs('Aug 16, 5pm (UTC)', aug))
      .toBe(Date.parse('2026-08-16T17:00:00.000Z'));
  });

  it('still parses with-minutes text identically after the minutes went optional', () => {
    expect(resetsAtMs('Jul 15 at 12:19am (Europe/London)', new Date('2026-07-14T00:00:00Z')))
      .toBe(Date.parse('2026-07-14T23:19:00.000Z'));
  });

  it('parses the year Claude adds when the reset falls in the next year', () => {
    const dec = new Date('2026-12-28T17:00:00Z');
    expect(resetsAtMs('Jan 2, 2027, 4am (America/New_York)', dec)).toBe(Date.parse('2027-01-02T09:00:00.000Z'));
    expect(resetsAtMs('Jan 2, 2027, 4:30pm (UTC)', dec)).toBe(Date.parse('2027-01-02T16:30:00.000Z'));
    expect(resetsAtMs('Jan 2, 2027 at 4am (UTC)', dec)).toBe(Date.parse('2027-01-02T04:00:00.000Z'));
  });

  it('takes a printed year at its word instead of trying the years around it', () => {
    const dec = new Date('2026-12-28T17:00:00Z');
    expect(resetsAtMs('Jan 2, 2026, 4am (UTC)', dec)).toBeNull();
    expect(resetsAtMs('Jan 2, 2028, 4am (UTC)', dec)).toBeNull();
  });

  it('returns null on unparseable input, matching parseResetsAt', () => {
    expect(resetsAtMs('soon', now)).toBeNull();
    expect(resetsAtMs('', now)).toBeNull();
    expect(resetsAtMs(null, now)).toBeNull();
  });

  it('parseResetsAt is the ISO wrapper over the same instant', () => {
    const ms = resetsAtMs('Jul 12, 6:59pm (UTC)', now);
    expect(parseResetsAt('Jul 12, 6:59pm (UTC)', now)).toBe(new Date(ms).toISOString());
  });
});

describe('deriveLimitId', () => {
  it('maps the session line to plain session', () => {
    expect(deriveLimitId('session')).toBe('session');
    expect(deriveLimitId('Session')).toBe('session');
  });

  it('maps the all-models weekly line to week_all', () => {
    expect(deriveLimitId('week (all models)')).toBe('week_all');
  });

  it('canonicalizes "all models" to week_all whether or not it is parenthesized', () => {
    // Wording drift: Claude may drop the parens. Both must yield the SAME id so
    // one semantic never forks into week_all vs week_all_models (MAJOR 1).
    expect(deriveLimitId('week (all models)')).toBe('week_all');
    expect(deriveLimitId('week all models')).toBe('week_all');
    expect(deriveLimitId('Week (all models)')).toBe('week_all');
    expect(deriveLimitId('week (all models)')).toBe(deriveLimitId('week all models'));
  });

  it('maps a named weekly line to week_<slug>', () => {
    expect(deriveLimitId('week (Fable)')).toBe('week_fable');
    expect(deriveLimitId('week (Sonnet 5)')).toBe('week_sonnet_5');
    expect(deriveLimitId('week (Claude Opus 4.8)')).toBe('week_claude_opus_4_8');
  });

  it('slugs the whole suffix when a weekly line has no parentheses (wording drift)', () => {
    // Distinct future weekly wordings must NOT all collapse to week_other.
    expect(deriveLimitId('week fable')).toBe('week_fable');
    expect(deriveLimitId('week sonnet 5')).toBe('week_sonnet_5');
  });

  it('never crashes on unknown / empty / nullish labels', () => {
    expect(deriveLimitId('week ()')).toBe('week_other');
    expect(deriveLimitId('something odd')).toBe('something_odd');
    expect(deriveLimitId('')).toBe('week_other');
    expect(deriveLimitId(null)).toBe('week_other');
    expect(deriveLimitId(undefined)).toBe('week_other');
  });
});

describe('parseUsageLimits id dedup', () => {
  it('gives every colliding row a distinct id (identical labels)', () => {
    // Two identical weekly lines both derive week_other; they are genuinely
    // indistinguishable, so a positional tiebreak is acceptable — but the ids
    // must still be unique so clients keyed by id don't clobber one another.
    const raw = [
      'Current week (): 10% used · resets soon',
      'Current week (): 20% used · resets soon',
    ].join('\n');
    const { lines } = parseUsageLimits(raw);
    expect(lines).toHaveLength(2);
    expect(new Set(lines.map((l) => l.id)).size).toBe(lines.length);
    for (const l of lines) expect(l.id.startsWith('week_other')).toBe(true);
  });

  it('maps each DISTINCT label to a stable id regardless of row order', () => {
    // Two distinct labels that collide on the same base id (week_other). The
    // disambiguator is a hash of the full label, NOT first-seen order, so
    // reversing the rows must preserve each label -> id mapping (MAJOR 2).
    const rowA = 'Current week (!!!): 10% used · resets soon';
    const rowB = 'Current week (???): 20% used · resets soon';

    const fwd = parseUsageLimits([rowA, rowB].join('\n')).lines;
    const rev = parseUsageLimits([rowB, rowA].join('\n')).lines;

    // Base id collides -> both are suffixed, and the two ids are distinct.
    expect(fwd.map((l) => l.id).every((id) => id.startsWith('week_other_'))).toBe(true);
    expect(new Set(fwd.map((l) => l.id)).size).toBe(2);

    // label -> id is identical in both orderings.
    const mapOf = (lines) => Object.fromEntries(lines.map((l) => [l.label, l.id]));
    expect(mapOf(rev)).toEqual(mapOf(fwd));
  });
});

describe('parseResetsAt', () => {
  const now = new Date('2026-07-08T00:00:00Z');

  it('parses an am time to a UTC ISO timestamp', () => {
    expect(parseResetsAt('Jul 9, 12:59am (UTC)', now)).toBe('2026-07-09T00:59:00.000Z');
  });

  it('parses a pm time', () => {
    expect(parseResetsAt('Jul 12, 6:59pm (UTC)', now)).toBe('2026-07-12T18:59:00.000Z');
  });

  it('rolls to next year when the month/day is far in the past', () => {
    expect(parseResetsAt('Jan 2, 3:00am (UTC)', new Date('2026-12-30T00:00:00Z')))
      .toBe('2027-01-02T03:00:00.000Z');
  });

  it('keeps a reset less than 24h in the past in the current year', () => {
    expect(parseResetsAt('Jul 9, 12:59am (UTC)', new Date('2026-07-09T06:00:00Z')))
      .toBe('2026-07-09T00:59:00.000Z');
  });

  it('returns null on unparseable input', () => {
    expect(parseResetsAt('soon', now)).toBeNull();
    expect(parseResetsAt('', now)).toBeNull();
    expect(parseResetsAt(null, now)).toBeNull();
    expect(parseResetsAt('Julember 9, 12:59am (UTC)', now)).toBeNull();
    expect(parseResetsAt('Jul 9, 12:59am (PST)', now)).toBeNull();
  });

  it('fails open on stale mid-year text more than 24h in the past', () => {
    expect(parseResetsAt('Jul 9, 12:59am (UTC)', new Date('2026-08-15T00:00:00Z')))
      .toBeNull();
  });

  it('still rolls Dec->Jan when the reset is imminent', () => {
    expect(parseResetsAt('Jan 1, 12:59am (UTC)', new Date('2026-12-31T12:00:00Z')))
      .toBe('2027-01-01T00:59:00.000Z');
  });

  it('parses a previous-year date just past midnight within tolerance', () => {
    expect(parseResetsAt('Dec 31, 11:59pm (UTC)', new Date('2027-01-01T06:00:00Z')))
      .toBe('2026-12-31T23:59:00.000Z');
  });

  it('fails open when the date is beyond the 8-day future horizon', () => {
    expect(parseResetsAt('Jul 20, 12:00pm (UTC)', new Date('2026-07-01T00:00:00Z')))
      .toBeNull();
  });

  it('parses the "at" separator with a UTC zone', () => {
    expect(parseResetsAt('Jul 9 at 12:59am (UTC)', now)).toBe('2026-07-09T00:59:00.000Z');
  });

  it('converts a summer-time IANA zone to UTC (BST = UTC+1)', () => {
    expect(parseResetsAt('Jul 15 at 12:19am (Europe/London)', new Date('2026-07-14T22:00:00Z')))
      .toBe('2026-07-14T23:19:00.000Z');
  });

  it('converts the same zone in winter without the DST offset (GMT)', () => {
    expect(parseResetsAt('Jan 10 at 3:00pm (Europe/London)', new Date('2027-01-10T00:00:00Z')))
      .toBe('2027-01-10T15:00:00.000Z');
  });

  it('converts a US zone across the date line to the right UTC day', () => {
    // EDT is UTC-4: 12:19am Jul 15 New York = 4:19am Jul 15 UTC.
    expect(parseResetsAt('Jul 15 at 12:19am (America/New_York)', new Date('2026-07-14T22:00:00Z')))
      .toBe('2026-07-15T04:19:00.000Z');
  });

  it('rolls the year correctly for a zoned Dec->Jan reset', () => {
    // GMT in winter: 12:59am Jan 1 London = 12:59am Jan 1 UTC, next year.
    expect(parseResetsAt('Jan 1 at 12:59am (Europe/London)', new Date('2026-12-31T12:00:00Z')))
      .toBe('2027-01-01T00:59:00.000Z');
  });

  it('fails open on zone names Intl rejects or legacy abbreviations', () => {
    expect(parseResetsAt('Jul 9 at 12:59am (Not/AZone)', now)).toBeNull();
    expect(parseResetsAt('Jul 9 at 12:59am (BST)', now)).toBeNull();
  });
});

describe('formatLimits', () => {
  it('renders an absolute reset in the caller’s zone without changing shared lines or unparsed text', () => {
    const line = { label: 'Weekly', percent: 42, resets: '23:15 UTC', resets_at: '2026-12-26T23:15:00Z' };
    const parsed = { ok: true, lines: [line, { label: 'Other', percent: 0, resets: 'soon' }] };
    expect(formatLimits(parsed, '', 'Europe/Berlin').plain).toContain('Dec 27, 2026, 12:15 AM Berlin');
    expect(formatLimits(parsed, '', 'Europe/Berlin').plain).toContain('resets soon');
    expect(formatLimits(parsed, '').plain).toContain('23:15 UTC');
  });

  it('produces a plain-text headline block', () => {
    const parsed = parseUsageLimits(SUBSCRIPTION_SAMPLE);
    const { plain } = formatLimits(parsed, SUBSCRIPTION_SAMPLE);
    expect(plain).toContain('Subscription Usage');
    expect(plain).toContain('Session: 39% · resets Jul 9, 12:59am (UTC)');
    expect(plain).toContain('Week (all models): 66% · resets Jul 12, 6:59pm (UTC)');
    expect(plain).toContain('Week (Fable): 100% · resets Jul 12, 6:59pm (UTC)');
    // The breakdown must not leak into the formatted output.
    expect(plain).not.toContain('requests');
  });

  it('falls back to the raw text when parsing found nothing', () => {
    const raw = 'Login required. Run `claude` to authenticate.';
    const parsed = parseUsageLimits(raw);
    expect(formatLimits(parsed, raw)).toEqual({ plain: raw });
  });

});

// `claude -p /usage` scans the box's local session transcripts, so on a box
// with a few hundred sessions it runs for about 50 s. A fixed 30 s timeout
// killed it and the account meters went missing from the status frame.
describe('usageFetchTimeoutMs', () => {
  it('defaults well above the ~50 s a busy box needs', () => {
    expect(usageFetchTimeoutMs({})).toBe(DEFAULT_USAGE_FETCH_TIMEOUT_MS);
    expect(DEFAULT_USAGE_FETCH_TIMEOUT_MS).toBeGreaterThanOrEqual(120000);
  });

  it('honours a valid USAGE_FETCH_TIMEOUT_MS override', () => {
    expect(usageFetchTimeoutMs({ USAGE_FETCH_TIMEOUT_MS: '90000' })).toBe(90000);
    expect(usageFetchTimeoutMs({ USAGE_FETCH_TIMEOUT_MS: ' 240000 ' })).toBe(240000);
  });

  it('falls back to the default on junk, sub-second or fractional values', () => {
    for (const bad of ['', 'abc', '90000ms', '5', '0', '-1', '1500.5']) {
      expect(usageFetchTimeoutMs({ USAGE_FETCH_TIMEOUT_MS: bad })).toBe(DEFAULT_USAGE_FETCH_TIMEOUT_MS);
    }
  });

  it('is what the /usage one-shot in index.js waits for, not a fixed literal', () => {
    const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const start = index.indexOf('function fetchUsageLimitsText(');
    const fn = index.slice(start, index.indexOf('\n}\n', start));
    expect(fn).toMatch(/\}, usageFetchTimeoutMs\(\)\);/);
    expect(fn).not.toMatch(/\}, \d+\);/);
  });
});

describe('USAGE_PROBE_ARGS', () => {
  it('runs /usage as a text one-shot', () => {
    expect(USAGE_PROBE_ARGS.slice(0, 4)).toEqual(['-p', '/usage', '--output-format', 'text']);
  });

  it('starts no MCP servers: strict MCP config and no --mcp-config', () => {
    // A browser MCP registered for the probe's working directory used to start
    // an Xvfb on every probe that outlived it.
    expect(USAGE_PROBE_ARGS).toContain('--strict-mcp-config');
    expect(USAGE_PROBE_ARGS).not.toContain('--mcp-config');
  });

  it('is the argument list index.js spawns', () => {
    const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    expect(src).toContain("spawn('claude', [...USAGE_PROBE_ARGS],");
    expect(src).not.toMatch(/spawn\('claude', \['-p', '\/usage'/);
  });
});
