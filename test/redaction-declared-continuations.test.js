import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { declaredNextLineCases, declaredValueFormatting } from './fixtures/redaction-text.js';

describe.each([false, true])('declared JSON continuation values (room %s)', roomText => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(declaredNextLineCases)('protects a plain-word next-line value: $text', ({ text, secret }) => {
    let input = text + '\nThe following line stays visible.';
    for (let depth = 0; depth < 3; depth++) {
      input = JSON.stringify({ body: input, next: 'ordinary' });
      const safe = redact(input);
      expect(safe).not.toContain(secret);
      expect(safe).toContain('The following line stays visible.');
      expect(JSON.parse(safe).next).toBe('ordinary');
    }
  });
  it.each(['password:', 'DB_PASSWORD=', 'api_key:'])('preserves multiword prose following %s', label => {
    for (const gap of [' \n', '\n\n  ']) {
      let input = label + gap + 'The next line is prose';
      expect(redact(input)).toBe(input);
      for (let depth = 0; depth < 3; depth++) {
        input = JSON.stringify({ body: input, next: 'ordinary' });
        expect(redact(input)).toBe(input);
      }
    }
  });
  it.each(['password:', 'DB_PASSWORD=', 'api_key:'])('bounds the plain word after many blank lines: %s', label => {
    const text = JSON.stringify({ body: label + '\n \t'.repeat(600) + '\nfixtureletters\nThe following line stays visible.', next: 'ordinary' });
    const safe = redact(text);
    expect(safe).not.toContain('fixtureletters');
    expect(safe).toContain('The following line stays visible.');
    expect(JSON.parse(safe).next).toBe('ordinary');
  });
  it.each(declaredValueFormatting)('keeps multiword prose after formatting: %s', format => {
    for (const label of ['password:', 'DB_PASSWORD=', 'api_key:']) {
      let input = label + '\n' + format.replace('VALUE', 'The next line is prose');
      for (let depth = 0; depth < 3; depth++) {
        input = JSON.stringify({ body: input, next: 'ordinary' });
        const safe = redact(input);
        expect(safe).toContain('The next line is prose');
        expect(JSON.parse(safe).next).toBe('ordinary');
      }
    }
  });
  it.each(['#word', '//word', '<!--word-->', '```word', '\\'])('retains masking of a formatting-like value: %s', value => {
    const input = JSON.stringify({ body: 'password:\n' + value + '\nThe next line is prose', next: 'ordinary' });
    const safe = redact(input);
    expect(JSON.parse(safe).body).not.toContain(value);
    expect(safe).toContain('The next line is prose');
    expect(JSON.parse(safe).next).toBe('ordinary');
  });
  it('indexes repeated formatting without rescanning the field', () => {
    const text = JSON.stringify({ body: 'password:\n```text\n# note\n\\\n'.repeat(4096) + 'fixtureletters', next: 'ordinary' });
    const started = performance.now();
    const safe = redact(text);
    expect(safe).not.toContain('fixtureletters');
    expect(JSON.parse(safe).next).toBe('ordinary');
    expect(performance.now() - started).toBeLessThan(1500);
  });
  it('checks repeated blank declared lines without rescanning the field', () => {
    const text = JSON.stringify({ body: 'password:\n  \n'.repeat(4096) + 'fixtureletters' });
    const started = performance.now();
    expect(redact(text)).not.toContain('fixtureletters');
    expect(performance.now() - started).toBeLessThan(1500);
  });
  it.each(['---\n', '<code>\n', '/* note */\n', 'Value:\n', '> \n'])(
    'indexes long runs of formatting rows: %s', row => {
      const input = JSON.stringify({ body: 'password:\n' + row.repeat(4096) + 'fixtureletters\nThe next line is prose', next: 'ordinary' });
      const started = performance.now();
      const safe = redact(input);
      expect(safe).not.toContain('fixtureletters');
      expect(safe).toContain('The next line is prose');
      expect(JSON.parse(safe).next).toBe('ordinary');
      expect(performance.now() - started).toBeLessThan(1500);
    });
  it('bounds table-marker checks on long multiword prose', () => {
    const input = JSON.stringify({ body: 'password:\nThe' + ' '.repeat(65536) + 'next line is prose', next: 'ordinary' });
    const started = performance.now();
    expect(redact(input)).toBe(input);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
