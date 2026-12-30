import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { yamlContinuationCases, STRUCTURED_SECRET } from './fixtures/redaction-text.js';

describe.each([false, true])('YAML continuation (room mode %s)', roomText => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(yamlContinuationCases)('checks $label', ({ text }) => {
    const safe = redact(text);
    expect(safe).not.toContain(STRUCTURED_SECRET);
    expect(safe).toContain('next: ordinary');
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

it.each(['rollout version 2', 'next week at 14:30', '1 step remains'])('keeps comma-continued prose followed by %s', next => {
  const text = `session: |\n  ordinary introduction,\n  ${next}\nnext: ordinary`;
  expect(createPublishRedactor({ env: {}, roomText: true })(text)).toBe(text);
});

it('does not classify later prose as part of a closed quoted value', () => {
  const text = 'session: |\n  "ordinary prose"\n  rollout version 2\nnext: ordinary';
  expect(createPublishRedactor({ env: {}, roomText: true })(text)).toBe(text);
});
