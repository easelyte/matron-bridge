import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { cleanRoomText, federatedMessageLimit } from '../lib/room-message-limits.js';

describe('federated room message limit', () => {
  it.each(['\n', '\r\n', '\r', '\v', '\f', '\u0085', '\u2028', '\u2029'])('counts %j as a line break', (lineBreak) => {
    expect(federatedMessageLimit(Array(300).fill('a').join(lineBreak))).toBeNull();
    expect(federatedMessageLimit(Array(301).fill('a').join(lineBreak))).toBe('That message is too long: over 300 lines.');
  });

  it('measures characters after hidden ones are gone', () => {
    expect(federatedMessageLimit('a'.repeat(16000) + '\u200b')).toBeNull();
    expect(federatedMessageLimit('a'.repeat(16001))).toBe('That message is too long: over 16,000 characters.');
  });

  // The journal keeps a byte-identical copy of this file and tests its cleanBody against it.
  const vectors = JSON.parse(fs.readFileSync(new URL('./fixtures/room-text-vectors.json', import.meta.url), 'utf8'));
  it.each(vectors)('cleans text like the journal: $name', ({ input, clean, limit }) => {
    const body = input.map(([text, times]) => text.repeat(times)).join('');
    expect(federatedMessageLimit(body)).toBe(limit && `That message is too long: over ${limit}.`);
    if (clean !== undefined) expect(cleanRoomText(body)).toBe(clean);
  });
});
