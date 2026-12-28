import { describe, expect, it } from 'vitest';
import { datedTime, expiryTime, formatTimerFireAt, resetTime, resumedZone, renderHomeZone, sentNote, sessionDate, userZone, validZone } from '../lib/user-time.js';
import { agentBlocks, tagSentNote, planQueueFlush } from '../lib/queue-flush.js';

const ts = Date.UTC(2026, 11, 26, 14, 15);
const berlin = 'Europe/Berlin';
const home = 'America/New_York';
const text = value => [{ type: 'text', text: value }];

describe('private user time', () => {
  it('validates named zones and resolves the conversation before home', () => {
    for (const bad of [false, null, {}, 'x'.repeat(65), 'Bad/Zone', '+05:00', '-08', 0]) expect(validZone(bad)).toBeNull();
    expect(validZone('UTC')).toBe('UTC');
    expect(userZone({ lastUserZone: berlin }, home)).toBe(berlin);
    expect(userZone({}, home)).toBe(home);
    expect(userZone({ foreignTurn: {} }, home)).toBeNull();
    expect(userZone({})).toBeNull();
    expect(renderHomeZone('{{HOME_TIME_ZONE}}', home)).toBe(home);
    expect(renderHomeZone('{{HOME_TIME_ZONE}}', null)).toContain('unknown');
  });

  it('uses the event instant, falling back only to home for a missing device zone', () => {
    expect(sentNote({ ts, sentTz: berlin }, home)).toBe('[Matron: sent Sat Dec 26, 3:15 PM in Berlin (Europe/Berlin)]');
    expect(sentNote({ ts, sentTz: 'bad' }, home)).toBe("[Matron: sent Sat Dec 26, 9:15 AM New York time (America/New_York), the user's home zone]");
    expect(sentNote({ ts })).toBeNull();
    expect(sentNote({}, home)).toBeNull();
    expect(sentNote({ ts: 'bad' }, home)).toBeNull();
  });

  it('never shows an Etc/GMT zone as the opposite offset', () => {
    expect(sentNote({ ts, sentTz: 'Etc/GMT+5' })).toBe('[Matron: sent Sat Dec 26, 9:15 AM in Etc/GMT+5 (Etc/GMT+5)]');
  });

  it('keeps command input intact, including a queued edit to a command', () => {
    for (const command of ['/compact', '/context full', '/help', '!stop', '!echo x']) {
      const blocks = tagSentNote(text(command), 'private');
      expect(agentBlocks(blocks)).toBe(blocks);
    }
    expect(agentBlocks(tagSentNote(text('//compact'), 'private'))).toEqual([...text('//compact'), ...text('private')]);
  });

  it('renders each queued note once on edits and retries, outside the mirror and original blocks', () => {
    const first = tagSentNote(text('draft'), 'first time');
    first.splice(0, 1, ...text('edited'));
    const photo = tagSentNote([{ type: 'image' }, ...text('caption')], 'second time');
    const queue = [first, text('routine'), photo];
    for (let attempt = 0; attempt < 2; attempt++) {
      const plan = planQueueFlush(queue, agentBlocks);
      expect(plan.blocks).toEqual([...text('edited\nfirst time\n\nroutine'), ...photo, ...text('second time')]);
      expect(plan.mirrorText).toBe('edited\n\nroutine\n\ncaption');
      expect(JSON.stringify(queue)).not.toContain('time');
    }
  });
});

describe('local bridge times', () => {
  it('only carries a device zone through a resume of the same conversation', () => {
    const saved = { journalConvoId: 'c1', lastUserZone: berlin };
    expect(resumedZone(saved, 'c1')).toBe(berlin);
    expect(resumedZone(saved, 'c2')).toBeNull();
    expect(resumedZone({ ...saved, lastUserZone: 'bad' }, 'c1')).toBeNull();
    expect(resumedZone({}, 'c1')).toBeNull();
  });

  it('uses the calendar day in the named zone, even across a UTC day boundary', () => {
    const createdAt = Date.parse('2026-12-26T22:30Z');
    const fireAt = Date.parse('2026-12-26T23:15Z');
    expect(formatTimerFireAt({ createdAt, fireAt }, berlin)).toBe('Dec 27, 2026, 12:15 AM Berlin');
    expect(formatTimerFireAt({ createdAt, fireAt: Date.parse('2026-12-27T00:15Z') }, home)).toBe('7:15 PM New York');
    const fire = new Date(fireAt);
    const fallback = fire.toDateString() === new Date(createdAt).toDateString()
      ? fire.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
      : fire.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
    expect(formatTimerFireAt({ createdAt, fireAt }, null)).toBe(fallback);
  });

  it('renders session dates, expirations and model resets on the correct side of midnight', () => {
    const t = Date.parse('2026-12-26T23:15Z');
    for (const render of [datedTime, expiryTime, sessionDate, resetTime]) {
      expect(render(t, berlin)).toBe('Dec 27, 2026, 12:15 AM Berlin');
    }
    expect(sessionDate(t, null)).toBe('2026-12-26 23:15');
    expect(resetTime(t)).toBe('Sat, 26 Dec 2026 23:15 UTC');
    expect(expiryTime(t)).toBe(new Date(t).toISOString());
  });
});
