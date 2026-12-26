import { describe, expect, it } from 'vitest';
import { renderHomeZone, sentNote, userZone, validZone } from '../lib/user-time.js';
import { agentBlocks, tagSentNote, planQueueFlush } from '../lib/queue-flush.js';

const ts = Date.UTC(2026, 11, 26, 14, 15);
const paris = 'Europe/Paris';
const home = 'America/New_York';
const text = value => [{ type: 'text', text: value }];

describe('private user time', () => {
  it('validates named zones and resolves the conversation before home', () => {
    for (const bad of [false, null, {}, 'x'.repeat(65), 'Bad/Zone', '+05:00', '-08', 0]) expect(validZone(bad)).toBeNull();
    expect(validZone('UTC')).toBe('UTC');
    expect(userZone({ lastUserZone: paris }, home)).toBe(paris);
    expect(userZone({}, home)).toBe(home);
    expect(userZone({ foreignTurn: {} }, home)).toBeNull();
    expect(userZone({})).toBeNull();
    expect(renderHomeZone('{{HOME_TIME_ZONE}}', home)).toBe(home);
    expect(renderHomeZone('{{HOME_TIME_ZONE}}', null)).toContain('unknown');
  });

  it('uses the event instant, falling back only to home for a missing device zone', () => {
    expect(sentNote({ ts, sentTz: paris }, home)).toBe('[Matron: sent Sat Dec 26, 3:15 PM in Paris (Europe/Paris)]');
    expect(sentNote({ ts, sentTz: 'bad' }, home)).toBe("[Matron: sent Sat Dec 26, 9:15 AM New York time (America/New_York), the user's home zone]");
    expect(sentNote({ ts })).toBeNull();
    expect(sentNote({}, home)).toBeNull();
    expect(sentNote({ ts: 'bad' }, home)).toBeNull();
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
