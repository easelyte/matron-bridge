import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { buildSecretLinks, SECRET_APP_LINK_MAX } from '../lib/secret-links.js';

const KEY = 'test-hmac-key';
const BASE = 'https://viewer.example';

function decode(link) {
  const token = new URL(link).searchParams.get('token');
  const [body, sig] = token.split('.');
  expect(createHmac('sha256', KEY).update(body).digest('base64url')).toBe(sig);
  return JSON.parse(Buffer.from(body, 'base64url').toString());
}

const payload = (over = {}) => ({ secretId: 'sec-1', label: 'Deploy key', roomId: '!r', exp: 1_900_000_000, ...over });

describe('buildSecretLinks', () => {
  it('gives people the short link and the apps the signed /secret address', () => {
    const { link, appLink } = buildSecretLinks({
      baseUrl: BASE, hmacSecret: KEY, payload: payload({ context: 'Why it is needed' }), shorten: () => `${BASE}/l/abc`,
    });
    expect(link).toBe(`${BASE}/l/abc`);
    expect(appLink.startsWith(`${BASE}/secret?token=`)).toBe(true);
    expect(decode(appLink)).toEqual(payload({ context: 'Why it is needed' }));
  });

  it('keeps the apps\' link inside the journal\'s item-link limit, dropping the context first', () => {
    const big = payload({ context: 'c'.repeat(2000), label: 'L'.repeat(400) });
    const { link, appLink } = buildSecretLinks({ baseUrl: BASE, hmacSecret: KEY, payload: big });
    // The people's link still carries everything.
    expect(decode(link)).toEqual(big);
    expect(appLink.length).toBeLessThanOrEqual(SECRET_APP_LINK_MAX);
    const app = decode(appLink);
    expect(app.context).toBeUndefined();
    expect(app.secretId).toBe('sec-1');
    expect(app.exp).toBe(big.exp);
    expect(Array.from(app.label).length).toBe(200);
    expect(app.label.endsWith('…')).toBe(true);
  });

  it('keeps a long context when it fits', () => {
    const { appLink } = buildSecretLinks({ baseUrl: BASE, hmacSecret: KEY, payload: payload({ context: 'c'.repeat(600) }) });
    expect(decode(appLink).context).toBe('c'.repeat(600));
  });

  it('gives the apps no link when even the trimmed one would not fit', () => {
    const { link, appLink } = buildSecretLinks({ baseUrl: `${BASE}/${'p'.repeat(2000)}`, hmacSecret: KEY, payload: payload() });
    expect(link).toBeTruthy();
    expect(appLink).toBeNull();
  });
});
