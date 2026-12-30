import { describe, expect, it } from 'vitest';
import { redactPrivateKeys } from '../lib/pem-redaction.js';

const marker = () => '00000000';
const masked = '[REDACTED:private-key-pem:00000000]';

describe('private-key delimiters', () => {
  it.each(['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED '])('masks a %sprivate key', label => {
    const text = `before\n-----BEGIN ${label}PRIVATE KEY-----\nfixture\n-----END ${label}PRIVATE KEY-----\nafter`;
    expect(redactPrivateKeys(text, marker)).toBe(`before\n${masked}\nafter`);
  });
  it('retains an outer block when an inner label closes first', () => {
    const text = '-----BEGIN PRIVATE KEY-----\nfirst\n-----BEGIN RSA PRIVATE KEY-----\nsecond\n-----END RSA PRIVATE KEY-----\nthird\n-----END PRIVATE KEY-----';
    expect(redactPrivateKeys(text, marker)).toBe(masked);
  });
  it('covers overlapping blocks and unrelated blocks once each', () => {
    const text = '-----BEGIN PRIVATE KEY-----\na\n-----BEGIN RSA PRIVATE KEY-----\nb\n-----END PRIVATE KEY-----\nc\n-----END RSA PRIVATE KEY-----\nkeep\n-----BEGIN EC PRIVATE KEY-----\nd\n-----END EC PRIVATE KEY-----';
    expect(redactPrivateKeys(text, marker)).toBe(`${masked}\nkeep\n${masked}`);
  });
  it('keeps unmatched delimiters and later independent text', () => {
    const text = '-----BEGIN PRIVATE KEY-----\nordinary\n-----END RSA PRIVATE KEY-----\nkeep';
    expect(redactPrivateKeys(text, marker)).toBe(text);
  });
  it('bounds work on a large log of unmatched openings', () => {
    const text = '-----BEGIN PRIVATE KEY-----\n'.repeat(40_000);
    const start = performance.now();
    expect(redactPrivateKeys(text, marker)).toBe(text);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
