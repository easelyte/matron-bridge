import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { yamlContinuationCases, taggedYamlCases, STRUCTURED_SECRET } from './fixtures/redaction-text.js';

describe.each([false, true])('YAML continuation (room mode %s)', roomText => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(yamlContinuationCases)('checks $label', ({ text }) => {
    const safe = redact(text);
    expect(safe).not.toContain(STRUCTURED_SECRET);
    expect(safe).toContain('next: ordinary');
  });
  it.each(taggedYamlCases)('protects $label in raw text and JSON', ({ text, secrets }) => {
    for (const newline of ['\n', '\r\n']) {
      let input = text.replaceAll('\n', newline);
      for (let depth = 0; depth < 3; depth++) {
        const safe = redact(input);
        for (const secret of secrets) expect(safe).not.toContain(secret);
        if (!depth) expect(safe).toContain('next: ordinary');
        if (depth) expect(JSON.parse(safe).next).toBe('outer ordinary');
        input = JSON.stringify({ body: input, next: 'outer ordinary' });
      }
    }
  });
  it.each(['|', '>'])('checks a bare %s credential split across short lines', style => {
    const safe = redact(`auth: ${style}\n  p4ss,\n  w0rd123\nnext: ordinary`);
    expect(safe).not.toMatch(/p4ss|w0rd123/);
    expect(safe).toContain('next: ordinary');
  });
  it.each(["p4''ss,", "p4ss\\''"])('checks doubled single quotes after %s', first => {
    const safe = redact(`auth: |\n  '${first}\n  w0rd123'\nnext: ordinary`);
    expect(safe).not.toContain('w0rd123');
    expect(safe).toContain('next: ordinary');
  });
});

it.each(['!!str ', '!custom ', '&anchor !!str '])('keeps tagged YAML room prose after %s', prefix => {
  const text = `session: ${prefix}|\n  The next line is prose\nnext: ordinary`;
  for (const input of [text, JSON.stringify({ body: text, next: 'outer ordinary' })]) {
    expect(createPublishRedactor({ env: {}, roomText: true })(input)).toBe(input);
  }
});

it.each(['rollout version 2', 'next week at 14:30', '1 step remains'])('keeps comma-continued prose followed by %s', next => {
  const text = `session: |\n  ordinary introduction,\n  ${next}\nnext: ordinary`;
  expect(createPublishRedactor({ env: {}, roomText: true })(text)).toBe(text);
});

it('does not classify later prose as part of a closed quoted value', () => {
  const text = 'session: |\n  "ordinary prose"\n  rollout version 2\nnext: ordinary';
  expect(createPublishRedactor({ env: {}, roomText: true })(text)).toBe(text);
});
