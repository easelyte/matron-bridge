// A built-in marker contains "secret-key:" too. Skip that label while
// continuing to check assignments immediately after other field separators.
const BARE_ASSIGNMENT = /(?<![A-Za-z0-9_.-])(?!(?<=\[REDACTED:)secret-key:[a-f0-9]{8}\])(["']?)((?:(?:api|private|access)[ \t]+key)|[A-Za-z_][A-Za-z0-9_.-]*)\1[^\S\r\n]*[:=]/gi;
// A credential name is an instruction to protect the value. Only these
// ordinary labels need a judgement about what the value looks like.
const AMBIGUOUS = /^(?:session|auth|cookie|jsessionid|phpsessid|(?:[\w.-]*[._-])?sid)$/i;
const PASSWORD_KEY = /(?:password|passwd|passphrase|pwd)$/i;
const CREDENTIAL_SUFFIX = /(?:secret|token|apikey|privatekey|accesskey|credential|bearer|authorization)$/i;
const AUTH_HEADER = /(?:authorization|bearer)$/i;
const COOKIE_HEADER = /^(?:set-)?cookie$/i;
const SESSION_COOKIE = /(?:^|[_.-])(?:sid|sess(?:ion)?(?:id)?|auth|jwt|[cx]srf|jsessionid|phpsessid)(?:$|[_.-])/i;
const COOKIE_PAIR = /([\w.!#$%&*+^|~-]+)[ \t]*=[ \t]*/y;
const COOKIE_FLAG = /(?:Secure|HttpOnly|Partitioned)\b/iy;
const NEXT_COOKIE = /[ \t]*;[ \t]*/y;
const COOKIE_VALUE = /[^;\r\n\0"'`]+/y;
const FILE_EXTENSION = /\.(?:[cm]?[jt]sx?|py|rb|php|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|sh|bash|zsh|ps1|sql|css|scss|html?|vue|svelte|md|txt|log|jsonl?|ya?ml|toml|xml|ini|conf|env|csv|pdf|png|jpe?g|svg|zip|gz)$/i;
const SENTENCE_END = /["'.!?)\]\x60]/;
const VALUE_START = /[^\S\r\n]*(?:(Bearer|Basic)[^\S\r\n]+)?/iy;
const PROSE_TOKEN = /[^\s,;}\0]{0,128}/y;
const QUERY_VALUE = /[^&#\s\0]*/y;
const QUOTED_VALUE = /"(?:\\[\s\S]|[^"\\\0])*"|'(?:\\[\s\S]|[^'\\\0])*'/y;
const URL_USERINFO = /((?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/)([^/?#@\s]+)@/gi;

const CLOCK = String.raw`\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2}|am|pm)?`;
const DATE = String.raw`\d{4}[-/]\d{1,2}[-/]\d{1,2}`;
const TIME = new RegExp(`^(?:${DATE}T)?${CLOCK}(?:[-–—/](?:${DATE}T)?${CLOCK})?$`, 'i');
const STATUS = /^(?:\d{1,6}|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|#?\d+(?:\.\d+)?(?:%|[-–—]#?\d+(?:\.\d+)?%?)|#\d+|v?\d+\.\d+(?:\.\d+){0,3}(?:-[\w.-]+)?(?:\+[\w.-]+)?)$/i;
const LINK_OR_END = /\[[^[\]\r\n]*\]\((?:[^()\s]|\([^()\s]*\))+\)|[\r\n\0]|$/g;
const HEADER_BOUNDARY = new RegExp(LINK_OR_END.source + String.raw`|\\[^\r\n]|["'\x60]`, 'g');
const QUOTE = /["'`]/;
const ONE_TOKEN = /[^\s\0]*/y;
const URL_START = /[a-z][a-z0-9+.-]*:\/\//iy;

function explicit(key, isSecretKey) {
  return PASSWORD_KEY.test(key) || CREDENTIAL_SUFFIX.test(key)
    || /^(?:api|private|access)\s+key$/i.test(key) || isSecretKey(key);
}

function containsCredentials(url, isSecretKey) {
  // URL_USERINFO has replaced even a lone username by this point.
  if (url.includes('[REDACTED:secret-key:')) return true;
  for (const [, key, value] of url.matchAll(/[?&]([\w.-]+)=([^&#\s]*)/g)) {
    if (!value || FILE_EXTENSION.test(key)) continue;
    if (AMBIGUOUS.test(key) ? credentialToken(withoutPunctuation(value)) : explicit(key, isSecretKey)) return true;
  }
  return false;
}

// Walk backwards once. An unanchored punctuation run followed by an end
// anchor retries every suffix when the last character is a letter.
function withoutPunctuation(token) {
  let end = token.length;
  while (end && SENTENCE_END.test(token[end - 1])) end--;
  return token.slice(0, end);
}

function credentialToken(token) {
  if (token.length < 8 || TIME.test(token) || STATUS.test(token) || FILE_EXTENSION.test(token)) return false;
  if (/^[a-z0-9]{20,}$/i.test(token)) return true;
  if (/^[a-z]+(?:_[a-z]+)+$/.test(token)) return false;
  if (/^(?:\.{0,2}|~)\/|\\/.test(token)) return false;
  if (token.includes('/') && !/[+=]/.test(token) && /^[a-z0-9_./-]+$/.test(token)) return false;
  return /\d|[a-z][A-Z]|[A-Z]{2}[a-z]/.test(token)
    || (token.length >= 16 && /[_.+/=-]/.test(token));
}

// Pair delimiters once, including on malformed input. Retrying an open-ended
// search from every BEGIN in a pasted log would rescan the same tail.
export function redactSendPem(text, secretMarker) {
  if (!text.includes('-----BEGIN ')) return text;
  const blocks = new Map();
  let through = 0;
  let output = '';
  for (const match of text.matchAll(/-----(BEGIN|END) ([A-Z0-9 -]{0,80}PRIVATE KEY)-----/g)) {
    const [, kind, label] = match;
    if (kind === 'BEGIN') {
      if (!blocks.has(label)) blocks.set(label, match.index);
      continue;
    }
    const start = blocks.get(label);
    if (start === undefined || start < through) continue;
    const end = match.index + match[0].length;
    output += text.slice(through, start) +
      `[REDACTED:private-key-pem:${secretMarker(text.slice(start, end))}]`;
    through = end;
    blocks.clear();
  }
  return output + text.slice(through);
}

// Sticky value patterns start exactly at the separator and always advance
// past what they consumed. Keep scanning after ordinary labels and URLs so
// "Build: token=..." and query parameters are checked too.
export function redactSendAssignments(text, isSecretKey, secretMarker) {
  text = text.replace(URL_USERINFO, (match, scheme, userInfo) =>
    `${scheme}[REDACTED:secret-key:${secretMarker(userInfo)}]@`);

  let checked = '';
  let scannedUrlEnd = 0;
  let through = 0;
  function mask(value, end) {
    if (!value) return;
    checked += text.slice(through, end - value.length) + `[REDACTED:secret-key:${secretMarker(value)}]`;
    through = end;
    BARE_ASSIGNMENT.lastIndex = end;
  }

  // Cookie attributes can be flags between pairs. Stop at unrelated text
  // so the ordinary assignment scan can take over again.
  function maskPairs(start) {
    let pos = start;
    while (pos < text.length) {
      COOKIE_PAIR.lastIndex = pos;
      const pair = COOKIE_PAIR.exec(text);
      if (pair) {
        const name = pair[1];
        pos = COOKIE_PAIR.lastIndex;
        const quote = QUOTE.test(text[pos]) ? text[pos++] : '';
        COOKIE_VALUE.lastIndex = pos;
        const value = COOKIE_VALUE.exec(text)?.[0].trimEnd() ?? '';
        if (SESSION_COOKIE.test(name) || explicit(name, isSecretKey) || credentialToken(value)) {
          mask(value, pos + value.length);
        }
        pos += value.length;
        if (quote && text[pos] === quote) pos++;
      } else {
        if (pos === start) return false;
        COOKIE_FLAG.lastIndex = pos;
        if (!COOKIE_FLAG.test(text)) break;
        pos = COOKIE_FLAG.lastIndex;
      }
      NEXT_COOKIE.lastIndex = pos;
      if (!NEXT_COOKIE.test(text)) break;
      pos = NEXT_COOKIE.lastIndex;
    }
    BARE_ASSIGNMENT.lastIndex = pos;
    return pos > start;
  }

  function maskToLineEnd(start, quote) {
    // Digest parameters can contain their own quotes. Only the enclosing
    // delimiter ends the header. Each match consumes its part of the line.
    HEADER_BOUNDARY.lastIndex = start;
    for (;;) {
      const match = HEADER_BOUNDARY.exec(text);
      if (match[0].startsWith('\\')) continue;
      if (QUOTE.test(match[0][0]) && match[0] !== quote) continue;
      const value = text.slice(start, match.index).trimEnd();
      mask(value, start + value.length);
      BARE_ASSIGNMENT.lastIndex = match.index;
      return;
    }
  }

  BARE_ASSIGNMENT.lastIndex = 0;
  for (let pair = BARE_ASSIGNMENT.exec(text); pair; pair = BARE_ASSIGNMENT.exec(text)) {
    const [, keyQuote, key] = pair;
    const cookie = COOKIE_HEADER.test(key);
    const ambiguous = AMBIGUOUS.test(key);
    if (FILE_EXTENSION.test(key) || (!cookie && !ambiguous && !explicit(key, isSecretKey))) continue;
    const query = pair[0].endsWith('=') && (text[pair.index - 1] === '?' || text[pair.index - 1] === '&');
    const start = BARE_ASSIGNMENT.lastIndex;
    if (!query && (cookie || AUTH_HEADER.test(key))) {
      // Start before any scheme. An outer curl quote encloses the header,
      // whereas object and YAML values can have their own quotes.
      let first = start;
      while (text[first] === ' ' || text[first] === '\t') first++;
      const outer = text[pair.index - 1];
      let quote = !keyQuote && QUOTE.test(outer) ? outer : '';
      if (QUOTE.test(text[first])) quote = text[first++];
      if (!cookie) {
        maskToLineEnd(first, quote);
        continue;
      }
      if (maskPairs(first)) continue;
    }
    VALUE_START.lastIndex = start;
    const [, scheme] = VALUE_START.exec(text);
    const valueStart = VALUE_START.lastIndex;
    // Scan a URL at most once even when it contains nested URL parameters.
    // Keep checking its individual fields, including a gap after ?token=.
    URL_START.lastIndex = valueStart;
    if (URL_START.test(text)) {
      if (valueStart < scannedUrlEnd) continue;
      ONE_TOKEN.lastIndex = valueStart;
      const url = ONE_TOKEN.exec(text)[0];
      scannedUrlEnd = ONE_TOKEN.lastIndex;
      if (containsCredentials(url, isSecretKey)) mask(url, scannedUrlEnd);
      continue;
    }

    const quoted = text[valueStart] === '"' || text[valueStart] === "'";
    if (!query && PASSWORD_KEY.test(key) && !(keyQuote && quoted)) {
      // Keep a following complete Markdown link intact. Resume *at* the
      // link so its title and query still receive the ordinary checks.
      LINK_OR_END.lastIndex = valueStart;
      const boundary = LINK_OR_END.exec(text).index;
      const value = text.slice(valueStart, boundary).trimEnd();
      mask(value, valueStart + value.length);
      BARE_ASSIGNMENT.lastIndex = boundary;
      continue;
    }

    if (quoted) {
      QUOTED_VALUE.lastIndex = valueStart;
      const match = QUOTED_VALUE.exec(text);
      if (match) {
        const value = match[0].slice(1, -1);
        URL_START.lastIndex = valueStart + 1;
        const cleanUrl = URL_START.test(text) && !containsCredentials(value, isSecretKey);
        if (!cleanUrl && (!ambiguous || credentialToken(value))) mask(value, QUOTED_VALUE.lastIndex - 1);
        BARE_ASSIGNMENT.lastIndex = QUOTED_VALUE.lastIndex;
        continue;
      }
    }

    if (!ambiguous) {
      const pattern = query ? QUERY_VALUE : ONE_TOKEN;
      pattern.lastIndex = valueStart;
      const value = pattern.exec(text)[0];
      if (scheme) {
        mask(text.slice(start, pattern.lastIndex).trimStart(), pattern.lastIndex);
      } else {
        mask(value, pattern.lastIndex);
      }
      continue;
    }

    // Limit lookahead at a non-match. Every colon in session:session:...
    // starts a possible field, so scanning the entire suffix would be quadratic.
    PROSE_TOKEN.lastIndex = valueStart;
    const preview = withoutPunctuation(PROSE_TOKEN.exec(text)[0]);
    if (!credentialToken(preview)) continue;
    const pattern = query ? QUERY_VALUE : ONE_TOKEN;
    pattern.lastIndex = valueStart;
    const token = pattern.exec(text)[0];
    const value = withoutPunctuation(token);
    mask(value, valueStart + value.length);
  }
  return checked + text.slice(through);
}
