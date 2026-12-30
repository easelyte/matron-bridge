const MAX_LINES = 300;
const MAX_CHARS = 16000;
const LINES = `${MAX_LINES} lines`;
const CHARS = `${MAX_CHARS.toLocaleString('en-US')} characters`;
// The journal's own words: a refusal is recognised by them.
const OVER_LINES = `That message is too long: over ${LINES}.`;
const OVER_CHARS = `That message is too long: over ${CHARS}.`;
export const ROOM_MESSAGE_LIMITS = `${LINES} or ${CHARS}`;

export function isRoomMessageRefusal({ ref, code, detail }) {
  return ref === 'publish' && code === 'bad_request' && (detail === OVER_LINES || detail === OVER_CHARS);
}

const FLAG = '\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f}';
const HIDDEN = new RegExp(`(${FLAG})|(?![\n\t\u200c\u200d])[\\p{Cc}\\p{Cf}\\p{Cs}\u{e0000}-\u{e007f}]`, 'gu');

// A copy of the journal's cleanBody. Both repositories test it against the
// same test/fixtures/room-text-vectors.json: change the two together.
export function cleanRoomText(body) {
  return body
    .replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, '\n')
    .replace(HIDDEN, '$1')
    .replace(/[\uFDD0-\uFDEF\uFFFE\uFFFF]|[\uD83F\uD87F\uD8BF\uD8FF\uD93F\uD97F\uD9BF\uD9FF\uDA3F\uDA7F\uDABF\uDAFF\uDB3F\uDB7F\uDBBF\uDBFF][\uDFFE\uDFFF]/g, '')
    .replace(/(?<=^|\n)(?:[^\S\n]*\n){2,}[^\S\n]*(?=\n|$)/gu, '\n');
}

// Match the journal's federated text normalization. A fresh opening goes
// into the journal before the federated room exists, so it needs this check
// before publishing. In existing rooms the journal makes the decision.
export function federatedMessageLimit(body) {
  if (body.length <= MAX_LINES) return null;
  const clean = cleanRoomText(body);
  // One newline at the end doesn't start another line.
  if (clean.split('\n', MAX_LINES).join('\n').length < clean.replace(/\n$/, '').length) return OVER_LINES;
  return clean.length > MAX_CHARS ? OVER_CHARS : null;
}

export const splitRoomMessage = (detail) => detail + ' Split it and send it again.';
