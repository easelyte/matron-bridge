import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { labelContinuationCases, STRUCTURED_SECRET } from './fixtures/redaction-text.js';

describe.each([false, true])('quoted labels and prose (room mode %s)', roomText => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(labelContinuationCases)('protects $label', ({ text }) => {
    const safe = redact(text);
    expect(safe).not.toContain(STRUCTURED_SECRET);
    expect(safe).toContain('[REDACTED:');
  });
  it.each([
    "tool --session='C:\\temp99'",
    '--cookie=SameSite=Lax;Secure',
    '--session=prod,eu-west-1',
    '--cookie cookies.txt',
  ])('keeps ordinary quoted labels and arguments: %s', text => {
    expect(redact(text)).toBe(text);
  });
});

it.each([
  'Session: "there are 2 items to review"',
  'Auth: "we use CamelCase in this module"',
  JSON.stringify({ text: 'Session: 14:30\nThen lunch' }),
  JSON.stringify({ text: 'Auth: v2\nRollout next week' }),
])('keeps ordinary room prose: %s', text => {
  expect(createPublishRedactor({ env: {}, roomText: true })(text)).toBe(text);
});

it.each([
  'Labels like "token:" and "password:" stay strict.\nThe 5" screen is fine.',
  'Use "token:" as the label.\nLater, a "quoted" word.\nAnd a stray " here.',
])('keeps label discussions readable in rooms and strict in chat: %s', text => {
  expect(createPublishRedactor({ env: {}, roomText: true })(text)).toBe(text);
  expect(createPublishRedactor({ env: {} })(text)).toContain('[REDACTED:');
});
