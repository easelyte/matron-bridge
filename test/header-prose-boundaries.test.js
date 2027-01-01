import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';

const cases = [
  ...['"', "'"].map(quote => ({
    first: `Authorization: Bearer ${quote}Authorization${quote}: version2 header`,
    later: `Next line says ${quote}ordinary${quote}.\nlast line`,
  })),
  { first: "Authorization: the user's id is u12345abc9 here", later: "Second ordinary line.\nLater, it's fine.\nFinal ordinary line." },
  { first: 'Authorization: a 5" screen', later: 'Second ordinary line.\nLater, "ordinary" text.\nFinal ordinary line.' },
  { first: 'Authorization: header said "Bearer then stopped', later: 'Second ordinary line.\nLater, "ordinary" text.\nFinal ordinary line.' },
];

describe.each([false, true])('header prose boundaries (room %s)', roomText => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(cases)('preserves following prose after $first', ({ first, later }) => {
    const text = `${first}\n${later}`;
    expect(redact(text)).toContain(`\n${later}`);
    const safe = JSON.parse(redact(JSON.stringify({ body: text, next: 'ordinary' })));
    expect(safe.body).toContain(`\n${later}`);
    expect(safe.next).toBe('ordinary');
  });
  it.each(['"', "'"])('checks an unclosed quoted credential on the next line %s', quote => {
    const text = `Authorization: Bearer ${quote}abc\nFixtureSecret99\nordinary next line`;
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
      const safe = redact(input);
      expect(safe).not.toContain('FixtureSecret99');
      expect(safe).toContain('ordinary next line');
      if (input !== text) expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
});
