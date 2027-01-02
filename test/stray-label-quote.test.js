import { describe, expect, it } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';

describe.each([false, true])('multiline strict label quotes (room %s)', roomText => {
  const redact = createPublishRedactor({ env: {}, roomText });
  it.each(['token', 'password', 'secret'])(
    'keeps complete %s values protected across prose-like lines', key => {
      for (const quote of ['"', "'"]) {
        const text = `${key}:${quote}ordinary prose on this line\n\nordinary fixture passphrase${quote}\nIndependent paragraph.`;
        const safe = redact(text);
        expect(safe).not.toContain('ordinary fixture passphrase');
        expect(safe).toContain('\nIndependent paragraph.');
        const json = JSON.parse(redact(JSON.stringify({ body: text, next: 'ordinary' })));
        expect(json.body).not.toContain('ordinary fixture passphrase');
        expect(json.next).toBe('ordinary');
      }
    });
  it.each(['"', "'"])('protects the complete value beyond a long prose passage %s', quote => {
    const text = `token:${quote}ordinary prose starts here\n${'More ordinary prose remains inside the value.\n'.repeat(50)}ordinary fixture passphrase${quote}`;
    for (const input of [text, JSON.stringify({ body: text, next: 'ordinary' })]) {
      const safe = redact(input);
      expect(safe).not.toContain('ordinary fixture passphrase');
    }
  });
  it('still protects an explicit multiline assignment', () => {
    const text = 'token="first-line\nfixture-data\nlast-line"';
    expect(redact(text)).not.toMatch(/first-line|fixture-data|last-line/);
  });
});
