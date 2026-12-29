const MAX_LINES = 300;
const MAX_CHARS = 16000;
const OVER_LINES = 'That message is too long: over 300 lines.';
const OVER_CHARS = 'That message is too long: over 16,000 characters.';

export function isRoomMessageRefusal({ ref, code, detail }) {
  return ref === 'publish' && code === 'bad_request' && (detail === OVER_LINES || detail === OVER_CHARS);
}

// Match the journal's federated text normalization. A fresh opening goes
// into the journal before the federated room exists, so it needs this check
// before publishing. In existing rooms the journal makes the decision.
export function federatedMessageLimit(body) {
  if (body.length <= MAX_LINES) return null;
  const clean = body
    .replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n')
    .replace(/(?![\n\t\u200c\u200d])[\p{Cc}\p{Cf}\p{Cs}\u{e0000}-\u{e007f}]/gu, '')
    .replace(/[\uFDD0-\uFDEF\uFFFE\uFFFF]|[\uD83F\uD87F\uD8BF\uD8FF\uD93F\uD97F\uD9BF\uD9FF\uDA3F\uDA7F\uDABF\uDAFF\uDB3F\uDB7F\uDBBF\uDBFF][\uDFFE\uDFFF]/g, '')
    .replace(/(?<=^|\n)(?:[^\S\n]*\n){2,}[^\S\n]*(?=\n|$)/gu, '\n');
  if (clean.split('\n', MAX_LINES).join('\n').length < clean.length) return OVER_LINES;
  return clean.length > MAX_CHARS ? OVER_CHARS : null;
}

export const splitRoomMessage = (detail) => detail + ' Split it and send it again.';
