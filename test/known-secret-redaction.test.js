import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { knownTokenCases } from './fixtures/redaction-text.js';

describe.each([false, true])('known token formats (room mode %s)', roomText => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(knownTokenCases)('checks $label through JSON escapes', ({ secrets: [value] }) => {
    for (const object of [{ text: value }, { [value]: 'ordinary' }]) {
      const encoded = JSON.stringify(object).replace(/[A-Za-z]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
      const safe = JSON.parse(redact(encoded));
      expect(JSON.stringify(safe)).not.toContain(value);
      expect(JSON.stringify(safe)).toContain('[REDACTED:');
    }
  });
  it('keeps ordinary provider names and incomplete examples unchanged', () => {
    const text = 'Prefixes ghp_, github_pat_, xoxb-, sk-ant-, glpat- and JWT describe token formats.';
    expect(redact(text)).toBe(text);
  });
});
