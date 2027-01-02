import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';

describe('ordinary room paths and prose', () => {
  const redact = createPublishRedactor({ env: {}, roomText: true });
  it.each(['session', 'auth', 'cookie'])('keeps an ordinary attached %s path', key => {
    for (const component of ['ApplicationData', 'SharedFolder']) {
      const text = `"${key}:" "prefix"src${'\\'.repeat(4)}${component}${'\\'.repeat(4)}file.js`;
      for (const input of [text, JSON.stringify({ body: text })]) expect(redact(input)).toBe(input);
    }
  });
  it.each(['./CookieJar2.txt', String.raw`src\\Build2026.json`, String.raw`lib\\Module2026.txt`])(
    'keeps an explicit ordinary file %s', value => {
      const text = `curl --cookie '${value}' https://example.com/`;
      for (const input of [text, JSON.stringify({ body: text })]) expect(redact(input)).toBe(input);
    });
  it.each(['Session: review this, CamelCase helps readers', 'Auth: discuss it; CamelCase remains useful', 'Cookie: this works, CamelCase helps the reader'])(
    'keeps prose after punctuation %s', text => {
      for (const input of [text, JSON.stringify({ body: text })]) expect(redact(input)).toBe(input);
    });
});
