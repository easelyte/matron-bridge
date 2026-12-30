// Fork-only additions to the room secret rules in room-text-redaction.js: a few
// more credential names, session ids, curl logins written in backticks, and
// header fields after a quoted "Authorization:" label. Upstream covers cookie
// headers, other Authorization headers and private keys.
// Delete this file and its use there once upstream covers these too.

const EXTRA_KEY = /(?:secret|token|apikey|privatekey|accesskey|credential|bearer|authorization|password|passwd|passphrase|pwd)$/i;
const PASSPHRASE = /(?:passphrase|pwd)$/i;
const SPACED_KEY = /^(?:api|private|access)[ \t]+key$/i;
const SESSION_ID = /^(?:jsessionid|phpsessid|(?:[\w.-]*[._-])?sid)$/i;
const AUTH_HEADER = /(?:authorization|bearer)$/i;
// Upstream checks these names itself.
const UPSTREAM_KEY = /^(?:_*(?:session|auth|cookie)|set-cookie)$/i;
// Key, separator and an optional opening quote. The marker written by an
// earlier pass is not an assignment.
const ASSIGNMENT = /(?<![\w.-])(?!(?<=\[REDACTED:)[\w.-]+:[a-f0-9]{8}\])((?:api|private|access)[ \t]+key|[A-Za-z_][\w.-]*)(\\{0,16}["'`])?[*_]{0,3}[ \t]*[:=][*_]{0,3}[ \t]*(\\{0,16}["'`])?/gi;
const KEY_QUOTE = /\\{0,16}["'`]$/;
const TOKEN = /(?:(?:Bearer|Basic)[ \t]+)?[^\s\0"'`\\]*/iy;
const QUERY_TOKEN = /[^\s\0"'`\\&#]*/y;
const SCHEME_FIELD = /^[ \t]*[\w-]+[ \t]+[\w-]+[ \t]*=[ \t]*\S/;
const CURL_LOGIN = /(?<![^\s"'`])(-u|--user)(?:=|[ \t]+)(?:(\\{0,16}["'])|([^\s`]+))/g;

// Quotes only pair within their own line, so a stray one covers at most the
// rest of it. A quote between "=" and a value opens a header field
// (response="..."), so that field's two quotes do not end the header.
function lineOrQuoteEnd(text, start, bound, quote) {
  const scan = /\\+["'`nr]?|["'`\r\n\0]/g;
  scan.lastIndex = start;
  let inField = false;
  for (let match = scan.exec(text); match && match.index < bound; match = scan.exec(text)) {
    const [found] = match;
    if (/^[\r\n\0]$/.test(found)) return match.index;
    // Inside a verified JSON string an odd backslash run before n or r is a line end.
    if (bound < text.length && /[nr]$/.test(found) && found.length % 2 === 0) return match.index;
    if (found !== quote) continue;
    if (inField) inField = false;
    else if (text[match.index - 1] === '=' && /[^\s,;}\])\\]/.test(text[match.index + found.length] ?? ' ')) inField = true;
    else return match.index;
  }
  return bound;
}

// Positions right after each closing quote. A line with an odd number of one
// kind of quote pairs none of them, so its values stay strictly checked.
function closingQuotes(text) {
  const closers = new Set();
  let line = new Map();
  const finishLine = () => {
    for (const ends of line.values()) {
      if (ends.length % 2 === 0) for (let i = 1; i < ends.length; i += 2) closers.add(ends[i]);
    }
    if (line.size) line = new Map();
  };
  for (const match of text.matchAll(/\\+["'`]?|["'`\r\n\0]/g)) {
    const [found] = match;
    if (/^[\r\n\0]$/.test(found)) { finishLine(); continue; }
    if (found.endsWith('\\')) continue;
    const end = match.index + found.length;
    // An apostrophe inside a word is not a quote.
    if (found === "'" && /\w/.test(text[match.index - 1] ?? '') && /\w/.test(text[end] ?? '')) continue;
    if (!line.has(found)) line.set(found, []);
    line.get(found).push(end);
  }
  finishLine();
  return closers;
}

export function isExtraRoomKey(key) {
  return EXTRA_KEY.test(key) || SPACED_KEY.test(key);
}

export function extraRoomSecretRanges(text, { isSecretKey, credentialValue, fieldEnd }) {
  const ranges = [];
  const closers = closingQuotes(text);
  const strictKey = key => isSecretKey(key) || isExtraRoomKey(key);
  const token = (start, pattern = TOKEN) => {
    pattern.lastIndex = start;
    const value = pattern.exec(text)[0].slice(0, Math.max(0, fieldEnd(start) - start));
    return { start, end: start + value.length, value };
  };
  ASSIGNMENT.lastIndex = 0;
  for (let match = ASSIGNMENT.exec(text); match; match = ASSIGNMENT.exec(text)) {
    const [, key, keyClose, valueQuote] = match;
    const start = ASSIGNMENT.lastIndex;
    const sessionId = SESSION_ID.test(key);
    if (!sessionId && (UPSTREAM_KEY.test(key) || !strictKey(key))) continue;
    const keyQuote = KEY_QUOTE.exec(text.slice(Math.max(0, match.index - 17), match.index))?.[0];
    // A quote that closes right after "name:" makes the name a label. The text
    // after it is ordinary unless a credential follows directly.
    const label = !keyClose && !!valueQuote && closers.has(start);
    const query = text[match.index - 1] === '?' || text[match.index - 1] === '&';
    if (AUTH_HEADER.test(key)) {
      if (!label || !SCHEME_FIELD.test(text.slice(start, start + 256))) continue;
      const end = lineOrQuoteEnd(text, start, fieldEnd(start), null);
      ranges.push({ start, end });
      ASSIGNMENT.lastIndex = Math.max(start, end);
      continue;
    }
    let found;
    if (label) {
      let first = start;
      while (text[first] === ' ' || text[first] === '\t') first++;
      found = token(first);
    } else if (valueQuote || (PASSPHRASE.test(key) && !query)) {
      // Upstream checks quoted values of the names it knows, except inside a
      // JSON string within a JSON string.
      if (isSecretKey(key) && !(keyClose && valueQuote?.startsWith('\\'))) continue;
      const end = lineOrQuoteEnd(text, start, fieldEnd(start), valueQuote ?? keyQuote);
      found = { start, end, value: text.slice(start, end) };
    } else {
      // For names upstream knows this adds what follows a comma, semicolon or
      // brace inside the same unbroken token.
      found = token(start, query ? QUERY_TOKEN : TOKEN);
    }
    if (!(sessionId || label) || credentialValue(found.value)) {
      const tail = /[,;})]*$/.exec(text.slice(Math.max(found.start, found.end - 16), found.end))[0];
      ranges.push({ start: found.start, end: found.end - tail.length });
    }
    ASSIGNMENT.lastIndex = Math.max(start, found.end);
  }

  CURL_LOGIN.lastIndex = 0;
  for (let match = CURL_LOGIN.exec(text); match; match = CURL_LOGIN.exec(text)) {
    const [, flag, quote, bare] = match;
    const start = CURL_LOGIN.lastIndex - (bare?.length ?? 0);
    const bound = fieldEnd(start);
    const end = quote ? lineOrQuoteEnd(text, start, bound, quote) : Math.min(CURL_LOGIN.lastIndex, bound);
    const login = text.slice(start, end);
    // Container tools use the same flags for user:group ids.
    const ids = flag === '-u' ? /^\d+:\d+$/ : /^[\w-]*:(?:\d{1,6}|[a-z_-]+)$/;
    if (login.includes(':') && !ids.test(login)) ranges.push({ start, end });
    CURL_LOGIN.lastIndex = Math.max(start, end);
  }
  return ranges;
}
