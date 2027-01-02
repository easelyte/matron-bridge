import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { redactJsonText } from '../lib/json-text-redaction.js';
import { embeddedJsonCases, ordinaryEscapedJsonCases } from './fixtures/redaction-text.js';

describe.each([false, true])('structured redaction (room mode %s)', (roomText) => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(ordinaryEscapedJsonCases)('preserves $label without exhausting the work limit', ({ text }) => {
    expect(redact(text)).toBe(text);
  });
  it('still checks a verified JSON fragment after escaped log output', () => {
    const text = ordinaryEscapedJsonCases[0].text + '\n' + '{"to\\u006ben":"FixtureSecret99","next":"ordinary"}';
    const safe = redact(text);
    expect(safe).toContain(ordinaryEscapedJsonCases[0].text);
    expect(safe).not.toContain('FixtureSecret99');
    expect(safe).toContain('"next":"ordinary"');
  });
  it('preserves duplicate keys, number literals and unchanged string spellings', () => {
    const text = '{ "next":90071992547409931234, "next":1e+99, "text":"\\u0061bc", "token":"FixtureSecret99" }';
    const safe = redact(text);
    expect(safe).toMatch(/^\{ "next":90071992547409931234, "next":1e\+99, "text":"\\u0061bc", "token":"\[REDACTED:/);
    expect(safe).not.toContain('FixtureSecret99');
    expect(() => JSON.parse(safe)).not.toThrow();
  });
  it.each([1, 2, 4, 8, 9, 12])('checks %i layers without losing neighbouring fields', (depth) => {
    let text = '--session=ab\nFixtureSecret99';
    for (let i = 0; i < depth; i++) text = JSON.stringify({ body: text, next: 'ordinary' });
    let safe = redact(text);
    expect(safe).not.toContain('FixtureSecret99');
    for (let i = 0; i < depth; i++) {
      const parsed = JSON.parse(safe);
      expect(parsed.next).toBe('ordinary');
      safe = parsed.body;
    }
    expect(safe).toContain('[REDACTED:');
  });
  it('bounds a nested URI to its own string field', () => {
    const text = JSON.stringify({ body: JSON.stringify({ uri: 'postgres://app:FixtureSecret99@example.com/app', next: 'alice@example.com' }) });
    const inner = JSON.parse(JSON.parse(redact(text)).body);
    expect(inner.uri).not.toContain('FixtureSecret99');
    expect(inner.next).toBe('alice@example.com');
  });
  it('keeps ordinary JSON byte for byte', () => {
    const text = '{"text":"ordinary prose\\nnext line", "items":[false, null, 123]}';
    expect(redact(text)).toBe(text);
  });
  it('indexes distant credential lines once across repeated assignments', () => {
    const body = 'X-Api-Key: Bearer X"a\nb\n'.repeat(4096) + 'FixtureSecret99"';
    const text = JSON.stringify({ body, next: 'ordinary' });
    const started = performance.now();
    const safe = redact(text);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(safe).not.toContain('FixtureSecret99');
    expect(JSON.parse(safe).next).toBe('ordinary');
  });
  it.each(embeddedJsonCases)('checks $label', ({ text }) => {
    let safe = redact(text);
    expect(safe).not.toContain('FixtureSecret99');
    if (text.startsWith('{')) {
      expect(JSON.parse(safe).next).toBe('outer ordinary');
      safe = JSON.parse(safe).body;
    }
    expect(safe).toContain('https://example.com/');
    const outer = JSON.parse(safe.slice(safe.indexOf("'") + 1, safe.lastIndexOf("'")));
    expect(outer.next).toBe('outer ordinary');
    expect(JSON.parse(outer.body).next).toBe('inner ordinary');
  });
  it.each(['A "quoted prefix: ', 'A "stray quote before ', 'Malformed { before '])('finds JSON after %s', prefix => {
    const text = prefix + '{"to\\u006ben":"FixtureSecret99","next":"ordinary"}';
    const safe = redact(text);
    expect(safe).not.toContain('FixtureSecret99');
    expect(safe).toContain('"next":"ordinary"');
  });
  it('refuses excessive malformed fragment scanning', () => {
    expect(() => redact('{'.repeat(65536))).toThrow('Nested JSON exceeds the secret-checking work limit');
  });
});

it('bounds nested parsing work even when each string layer hardly shrinks', () => {
  let text = 'ordinary '.repeat(8192);
  for (let depth = 0; depth < 12; depth++) text = JSON.stringify(text);
  expect(() => redactJsonText(text, { redactText: value => value, redactProperty: () => null }))
    .toThrow('Nested JSON exceeds the secret-checking work limit');
});
