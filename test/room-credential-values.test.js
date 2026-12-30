import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { filenameTokenCases, STRUCTURED_SECRET } from './fixtures/redaction-text.js';

describe('credential values and ordinary filenames', () => {
  const redact = createPublishRedactor({ env: {}, roomText: true });
  it.each(filenameTokenCases)('protects $label', ({ text }) => {
    expect(redact(text)).not.toContain(STRUCTURED_SECRET);
  });
  it.each(['cookies.txt', 'session.json', 'C:\\Users\\alice\\file.txt', 'src\\lib\\example.js'])('keeps the real file argument %s', value => {
    for (const key of ['session', 'auth', 'cookie']) {
      for (const text of [`tool --${key}=${value}`, `tool --${key} '${value}'`]) {
        expect(redact(text)).toBe(text);
      }
    }
  });
  it.each([',notes.txt', ';notes.txt', '\\nnotes.txt', '\\tnotes.txt', '\\u0020notes.txt'])('checks the credential before %s', suffix => {
    for (const key of ['session', 'auth', 'cookie']) {
      for (const prefix of ['', 'v2,', 'svc;']) {
        const text = `tool --${key}=${prefix}${STRUCTURED_SECRET}${suffix}`;
        expect(redact(text)).not.toContain(STRUCTURED_SECRET);
      }
    }
  });
  it.each([
    ['escaped domain login', 'CORP\\\\alice:fixtureletters', 'fixtureletters'],
    ['escaped opaque value', 'AbCdEf\\\\GhIjKlMn', 'GhIjKlMn'],
    ['mixed-case comma component', 'note, MixedCaseValue', 'MixedCaseValue'],
    ['later comma component', 'note, '.repeat(25) + 'FixtureSecret99', 'FixtureSecret99'],
  ])('checks complete quoted %s', (_label, value, protectedPart) => {
    for (const key of ['session', 'auth', 'cookie']) {
      for (const text of [`${key}: '${value}'`, `"${key}:" '${value}'`, `tool --${key} '${value}'`]) {
        for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
          expect(redact(input)).not.toContain(protectedPart);
        }
      }
    }
  });
});
