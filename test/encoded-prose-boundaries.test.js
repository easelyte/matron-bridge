import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';

describe.each([false, true])('encoded prose boundaries (room %s)', roomText => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(['password', 'token', 'secret', 'Authorization', 'api_key', 'X-Api-Key'])(
    'keeps later lines after a complete quoted %s value', key => {
      for (const quote of ['"', "'"]) {
        const body = `${quote}${key}:${quote} ${quote}FixtureSecret99${quote} \t\nordinary next line`;
        let input = body;
        for (let depth = 0; depth < 3; depth++) {
          input = JSON.stringify({ body: input, next: 'ordinary' });
          const output = redact(input);
          expect(output).not.toContain('FixtureSecret99');
          expect(output).toContain('ordinary next line');
          expect(JSON.parse(output).next).toBe('ordinary');
        }
      }
    });
  it.each(['Cookie', 'X-Api-Key'])(
    'retains a credential after an earlier quoted %s prefix', key => {
      for (const suffix of ['"p\nFixtureSecret99"', '"p\nX" FixtureSecret99', '"p\nfixtureletters"']) {
        const text = `${key}: 'X'${suffix}\nordinary next line`;
        const safe = JSON.parse(redact(JSON.stringify({ body: text, next: 'ordinary' })));
        expect(safe.body).not.toContain('FixtureSecret99');
        if (key !== 'Cookie' || !roomText) expect(safe.body).not.toContain('fixtureletters');
        expect(safe.next).toBe('ordinary');
      }
    });
  it.each(['api_key', 'X-Api-Key'])(
    'bounds plain prose after %s at its decoded line', key => {
      const body = `${key}: header is not set\nSecond ordinary line.\nThird ordinary line.`;
      const safe = JSON.parse(redact(JSON.stringify({ body, next: 'ordinary' })));
      expect(safe.body).toContain('\nSecond ordinary line.\nThird ordinary line.');
      expect(safe.next).toBe('ordinary');
    });
});
