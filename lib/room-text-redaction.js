import { extraRoomSecretRanges } from './room-extra-rules.js';
import { containsKnownSecret } from './known-secret-redaction.js';

// Only these labels commonly introduce prose rather than a credential.
const AMBIGUOUS = /^(?:session|auth|cookie)$/i;
// Marker labels are output metadata; a surrounding secret assignment still
// masks the entire value, including any marker-shaped input it contains.
const ASSIGNMENT = /(?<![A-Za-z0-9_.-])(?!(?<=\[REDACTED:)[A-Za-z_][A-Za-z0-9_.-]*:[a-f0-9]{8}\])(["']?)([A-Za-z_][A-Za-z0-9_.-]*)(?::(?=["']))?\1([^\S\r\n]*[:=][^\S\r\n]*)/gm;
const BARE_VALUE = /[^\r\n,;}\0]*/y;
const LINE_END = /[\r\n\0]|$/g;
const WORD_END = /[\s\0]|$/g;
const URL_SCHEME = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\//gi;
const URL_AUTHORITY_END = /[/?#\s"'<>]|$/g;
const URL_FULL_AUTHORITY_END = /[/?#\s]|$/g;
const URL_TOKEN_END = /\s|$/g;
const CLOCK = String.raw`\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2}|am|pm)?`;
const TIME = new RegExp(`^(?:\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}T)?${CLOCK}(?:[-–—/]${CLOCK})?$`, 'i');
const STATUS = /^(?:\d{1,6}|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|#?\d+(?:\.\d+)?(?:%|[-–—]#?\d+(?:\.\d+)?%?)|v?\d+\.\d+(?:\.\d+){0,3}(?:-[\w.-]+)?(?:\+[\w.-]+)?)$/i;
const FILE_EXTENSION = /\.(?:[cm]?[jt]sx?|py|rb|php|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|sh|bash|zsh|ps1|sql|css|scss|html?|vue|svelte|md|txt|log|jsonl?|ya?ml|toml|xml|ini|conf|env|csv|pdf|png|jpe?g|svg|zip|gz)$/i;
const QUOTED_CONTROL_ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
const COOKIE_ATTRIBUTE = /^(?:SameSite=(?:Lax|Strict|None)|Secure|HttpOnly|Partitioned)$/i;
const REGION = /^(?:us|eu|ap|sa|ca|cn|me|af|il|mx)-(?:gov-)?(?:east|west|north|south|central|northeast|southeast|northwest|southwest)-\d{1,2}$/i;
const ordinaryComponent = value => TIME.test(value) || STATUS.test(value) || /^v\d+$/i.test(value) || COOKIE_ATTRIBUTE.test(value) || REGION.test(value);

function credentialCandidate(start, quoted) {
  if (containsKnownSecret(start.slice(0, 256))) return true;
  if (/^(?:Bearer|Basic)\s+\S/i.test(start)) return true;
  // Bounded lookahead keeps repeated ordinary labels linear to scan.
  const token = (quoted ? start.slice(0, 128).trimEnd() : /^[^\s,;}\0]{0,128}/.exec(start)[0]).replace(/["'.!?)\]\x60]+$/, '');
  if (quoted && /\s/.test(token)) return false;
  const components = token.split(/[,;]/);
  if (components.length > 1 && components.every(part => ordinaryComponent(part) || /^[a-z]{1,19}$/.test(part))) return false;
  // A domain-qualified login carries a password even when that password is
  // all letters or has a filename-like suffix.
  if (/^[^\\:\s]+\\+[^\\:\s]+:\S/.test(token)) return true;
  if (/^(?:[a-z]:\\|\\\\|\.{1,2}\\)/i.test(token) || /\\[\s\S]*\\/.test(token)) return false;
  if (FILE_EXTENSION.test(token)) {
    const stem = token.replace(FILE_EXTENSION, '');
    // A suffix does not turn a credential into a file. Keep ordinary short
    // filenames, while protecting random-looking stems and appended filenames.
    return containsKnownSecret(stem) || (/\d/.test(stem) && /[a-z]/.test(stem) && /[A-Z]/.test(stem))
      || /^[a-z0-9]{20,}$/i.test(stem);
  }
  if (token.length < 8 || ordinaryComponent(token)) return false;
  if (/^[a-z0-9]{20,}$/i.test(token)) return true;
  if (/^[a-z]+(?:_[a-z]+)+$/.test(token)) return false;
  if (/^(?:\.{0,2}|~)\//.test(token)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) return false;
  // One backslash can separate a domain from a login. Exempt recognizable
  // Windows path prefixes and multi-component paths, not every backslash.
  if (token.includes('/') && !/[+=]/.test(token) && /^[a-z0-9_./-]+$/.test(token)) return false;
  return /\d|[a-z][A-Z]|[A-Z]{2}[a-z]/.test(token)
    || (token.length >= 16 && /[_.+/=-]/.test(token));
}

export function roomCredentialValue(value, quoted = false) {
  const start = value.trimStart().replace(/^["']/, '').trimStart();
  const unformatted = start.replace(/^[*_`]+/, '').trimStart().replace(/^["']/, '').trimStart();
  // Formatting and complete quoted-value checks only add protection; keep
  // the original candidate too so a formatting-like credential cannot escape.
  const candidates = text => {
    if (credentialCandidate(text, false) || (quoted && credentialCandidate(text, true))) return true;
    // File suffixes and encoded whitespace must not hide an earlier component
    // of a complete value. Explicit Windows path prefixes remain ordinary paths.
    if (/^(?:[a-z]:\\|\\\\|\.{1,2}\\)/i.test(text)) return false;
    const complete = quoted ? text.slice(0, 256) : /^[^\s\0]{0,256}/.exec(text)[0];
    if (/[,;]/.test(complete) && complete.split(/[,;]/).some(part => credentialCandidate(part.trimStart(), false))) return true;
    if (quoted && /\s/.test(complete) && !/\d|[A-Za-z0-9]{20}/.test(complete)) return false;
    if (!/[,;\p{Cc}]|\\(?:[nrtbf]|u(?:000[019abd]|0020))/iu.test(complete) && !(quoted && /\s/.test(complete))) return false;
    const parts = complete.replace(/\\(?:[nrtbf]|u(?:000[019abd]|0020))/gi, ' ').split(/[\s,;\p{Cc}]+/u);
    const prose = /\s/.test(complete);
    if (parts.some(part => credentialCandidate(part, false) && (!prose || /\d/.test(part) || part.length >= 20))) return true;
    // A short first piece can introduce a split credential. Times, versions
    // and ordinary words do not make a whole sentence a credential.
    const first = parts.find(Boolean) ?? '';
    return prose && /[a-z]/i.test(first) && /\d/.test(first) && !ordinaryComponent(first)
      && credentialCandidate(parts.join(''), true);
  };
  return candidates(start) || (unformatted !== start && candidates(unformatted));
}

function roomKey(key) {
  return key.replace(/^_+(?=(?:auth|session|cookie)$)/i, '');
}

export function shouldRedactRoomKey(key, value, isSecretKey, quoted = false) {
  key = roomKey(key);
  if (/^cookie$/i.test(key) && /^[\w.!#$%&*+^|~-]+\s*=/.test(value)
      && !value.split(/[;,]/).every(part => COOKIE_ATTRIBUTE.test(part.trim()))) return true;
  return isSecretKey(key) && (!AMBIGUOUS.test(key) || roomCredentialValue(value, quoted));
}

export function ordinaryCliReference(value) {
  const token = value.trim();
  return (FILE_EXTENSION.test(token) || /^(?:[a-z]:\\|\\\\|\.{1,2}\\|\.{0,2}\/|~\/)/i.test(token)
    || (token.split(/[,;]/).length > 1 && token.split(/[,;]/).every(part => ordinaryComponent(part) || /^[a-z]{1,19}$/.test(part))))
    && !roomCredentialValue(token, true);
}

function quoteLevel(delimiter) {
  let slashes = delimiter.length - 1;
  let level = 0;
  while (slashes % 2 === 1) { level++; slashes = Math.floor(slashes / 2); }
  return level;
}

function quotedClassificationValue(value, encodingLevel = 0) {
  let decoded = value.slice(0, 256);
  // The quote's encoding level tells us how many layers protect its content.
  // Interpret quoting and control escapes for classification only. Escaped
  // path separators remain backslashes; ranges still address the original.
  for (let level = encodingLevel; level > 0; level--) {
    decoded = decoded.replace(/\\(u[0-9a-fA-F]{4}|[\\/"'nrtbf])/g, (_match, escaped) => (
      escaped[0] === 'u' ? String.fromCharCode(Number.parseInt(escaped.slice(1), 16)) : QUOTED_CONTROL_ESCAPES[escaped] ?? escaped
    ));
  }
  // Quoted source values can escape a literal slash even outside JSON.
  // Decode that quoting without interpreting control-looking characters in
  // genuine paths such as C:\temp99 or changing a UNC prefix.
  if (!/^(?:[a-z]:\\|\\\\|\.{1,2}\\)/i.test(decoded)) {
    decoded = decoded.replace(/\\([\\/"'])/g, '$1');
  }
  // Serialized objects can add more string layers than the surrounding
  // delimiter reveals. A slash run immediately before a quote is ambiguous
  // syntax, so do not let it exempt a credential as a path. Other path
  // separators remain intact.
  return decoded.replace(/\\+(?=["'])/g, '');
}

function bareClassificationValue(value, encodingLevel = 0) {
  // Actual source whitespace ends a bare token; encoded whitespace belongs
  // to it. Decode that token without pulling later prose into classification.
  const token = /^[^\s,;}\0]{0,256}/.exec(value)[0];
  const decoded = quotedClassificationValue(token, encodingLevel);
  return decoded === token ? value : decoded;
}

function verifiedJsonStringFields(text) {
  const fields = [];
  const pending = [{ source: text, offsets: null, fields, depth: 0 }];
  // Repeatedly serialized strings can otherwise multiply parsing work by
  // their nesting depth. Exhausting this linear budget fails the send closed.
  let remaining = text.length * 8;
  while (pending.length) {
    const frame = pending.pop();
    if (!/^\s*[[{"]/.test(frame.source)) continue;
    remaining -= frame.source.length;
    if (remaining < 0) throw new Error('Nested JSON exceeds the secret-checking work limit');
    try { JSON.parse(frame.source); } catch { continue; }
    const original = (index) => frame.offsets ? frame.offsets[index] : index;
    for (const match of frame.source.matchAll(/"(?:\\[\s\S]|[^"\\])*"/g)) {
      const after = match.index + match[0].length;
      const field = { start: original(match.index), end: original(after), contentEnd: original(after - 1), depth: frame.depth, children: [] };
      frame.fields.push(field);
      const decoded = JSON.parse(match[0]);
      if (!/^\s*[[{"]/.test(decoded)) continue;
      // Map each decoded code unit back to its original source boundary.
      // Replacements always address the original, including escaped quotes.
      const offsets = new Uint32Array(decoded.length + 1);
      let through = match.index + 1;
      for (let index = 0; index < decoded.length; index++) {
        offsets[index] = original(through);
        through += frame.source[through] === '\\' ? (frame.source[through + 1] === 'u' ? 6 : 2) : 1;
      }
      offsets[decoded.length] = original(after - 1);
      pending.push({ source: decoded, offsets, fields: field.children, depth: frame.depth + 1 });
    }
  }
  return fields;
}

// Track quote pairs once, including escaped quotes in JSON prose. A quote
// closing an earlier string must never exempt a following secret assignment.
function quoteOpeners(text, recordDelimiter) {
  const openers = new Map();
  const states = new Map();
  const finishLine = (minimumLevel) => {
    for (const state of states.values()) {
      if (state.level < minimumLevel) continue;
      if (state.pending) for (const start of state.starts) openers.delete(start);
      state.starts = [];
      state.pending = false;
    }
  };
  // Consume even a backslash run without a following quote in one match.
  for (const match of text.matchAll(/\\+["'nr]?|["'\r\n]/g)) {
    const delimiter = match[0];
    if (/[\r\n]$/.test(delimiter)) { finishLine(0); continue; }
    if (/[nr]$/.test(delimiter)) {
      // JSON doubles the slash run at each encoding of a newline.
      let slashes = delimiter.length - 1;
      let level = 1;
      while (slashes % 2 === 0) { level++; slashes /= 2; }
      finishLine(level);
      continue;
    }
    if (!/["']$/.test(delimiter)) continue;
    // Each JSON encoding doubles backslashes and adds one before a quote.
    // Remove those odd layers to find the quote's level; even backslashes
    // are literal characters before an unescaped quote at that same level.
    const level = quoteLevel(delimiter);
    const pair = `${delimiter.at(-1)}:${level}`;
    recordDelimiter?.(match.index + delimiter.length, delimiter);
    // Apostrophes within words do not open or close quoted prose.
    if (delimiter === "'" && /[A-Za-z0-9]/.test(text[match.index - 1] || '') && /[A-Za-z0-9]/.test(text[match.index + 1] || '')) continue;
    let state = states.get(pair);
    if (!state) { state = { level, pending: false, starts: [] }; states.set(pair, state); }
    if (state.pending) state.pending = false;
    else {
      state.pending = true;
      openers.set(match.index + delimiter.length, delimiter);
      state.starts.push(match.index + delimiter.length);
    }
  }
  // An unmatched quote can shift every later apparent opener at its level.
  // Keep strict assignment checking on that line, without changing other lines.
  finishLine(0);
  return openers;
}

// "token:" names a label only when its first quote opens the quoted text.
// Quoted assignment keys are handled separately by the callers.
function quotedLabelEnd(text, openers, keyStart, valueStart, separator) {
  const delimiter = openers.get(keyStart);
  if (!separator.endsWith(':') || !delimiter) return 0;
  return text.startsWith(delimiter, valueStart) ? valueStart + delimiter.length : 0;
}

function roomUserInfoRanges(text, quotedValues) {
  const ranges = [];
  let whitespaceEnd = 0;
  let tokenEnd = 0;
  let tokenLastAt = -1;
  let quotedIndex = 0;
  URL_SCHEME.lastIndex = 0;
  for (let match = URL_SCHEME.exec(text); match; match = URL_SCHEME.exec(text)) {
    const scheme = match[0];
    const start = URL_SCHEME.lastIndex;
    while (quotedIndex < quotedValues.length && quotedValues[quotedIndex].end <= start) quotedIndex++;
    const quoted = quotedValues[quotedIndex];
    // Verified JSON fields bound their URIs. In plain text a quote may be
    // part of a raw password, so only whitespace can safely bound the token.
    const quotedEnd = quoted && quoted.start < start ? quoted.end - 1 : text.length;
    if (tokenEnd > quotedEnd) tokenEnd = 0;
    if (start >= tokenEnd) {
      if (start >= whitespaceEnd) {
        URL_TOKEN_END.lastIndex = start;
        whitespaceEnd = URL_TOKEN_END.exec(text).index;
      }
      tokenEnd = Math.min(whitespaceEnd, quotedEnd);
      // Cache this for nested URLs in one token so rescanning stays linear.
      const at = text.slice(start, tokenEnd).lastIndexOf('@');
      tokenLastAt = at < 0 ? -1 : start + at;
    }
    URL_AUTHORITY_END.lastIndex = start;
    const authorityEnd = URL_AUTHORITY_END.exec(text).index;
    const authority = text.slice(start, authorityEnd);
    let end;
    try {
      // A host:port followed by an email in its path has no credentials.
      new URL(`${scheme}${authority}`);
      const at = authority.lastIndexOf('@');
      if (at < 0) {
        // An empty port is valid, so app: followed by a raw quote can look
        // like a host even though the full authority contains credentials.
        // Paths and queries cannot add userinfo. Only retry at a raw quote
        // or angle bracket, and stop at the next authority delimiter, never
        // parse the remaining token once for every nested scheme.
        if (tokenLastAt < start || authorityEnd >= tokenEnd || !/["'<>]/.test(text[authorityEnd])) continue;
        URL_FULL_AUTHORITY_END.lastIndex = authorityEnd;
        const completeEnd = Math.min(tokenEnd, URL_FULL_AUTHORITY_END.exec(text).index);
        const complete = new URL(text.slice(match.index, completeEnd));
        if (!complete.username && !complete.password) continue;
      }
      // Even a valid authority can be a prefix of a raw password containing
      // @ and /, ? or #. Once userinfo is present, mask through the token's
      // last @ rather than expose the rest of that password as a path/query.
      end = tokenLastAt;
    } catch {
      // Raw connection strings can contain unescaped password punctuation.
      // A user: prefix with an invalid authority is checked through the last
      // @ in its token. Properly formed host:port URLs take the branch above.
      if (!/^[^/?#@\s:]*:/.test(authority) || tokenLastAt < start) continue;
      end = tokenLastAt;
    }
    ranges.push({ start, end });
    // Only consume the checked userinfo. A later URL in a path/query still
    // needs its own check, even when both URLs are in one whitespace token.
    URL_SCHEME.lastIndex = end + 1;
  }
  return ranges;
}

// Every detector sees the same text. Replacing an assignment before scanning
// URI userinfo (or the reverse) can erase the other rule's key or delimiter
// and expose a credential suffix. Merge overlapping spans before replacing.
export function redactRoomSecretValues(text, { isSecretKey, secretMarker, quotedKeyValue, structuredQuotedKeyValue, secretCliFlag, protectedHeader = () => false, strictAssignments = false }) {
  const shouldRedact = (key, value, _isSecretKey, quoted) =>
    (strictAssignments && isSecretKey(roomKey(key))) || shouldRedactRoomKey(key, value, isSecretKey, quoted);
  const ranges = [];
  const valueEnds = new Map();
  const unquotedEnd = (pattern, start) => {
    const cached = valueEnds.get(pattern);
    if (cached && start >= cached.start && start <= cached.end) return cached.end;
    pattern.lastIndex = start;
    const match = pattern.exec(text);
    const end = pattern === LINE_END || pattern === WORD_END ? match.index : pattern.lastIndex;
    valueEnds.set(pattern, { start, end });
    return end;
  };
  // Regex alone cannot prove a quote ends a field rather than belongs to a
  // raw URI password. Only valid JSON provides that structural guarantee.
  const jsonFields = verifiedJsonStringFields(text);
  const containingField = (index) => {
    let fields = jsonFields;
    let containing = null;
    while (fields.length) {
      let low = 0;
      let high = fields.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (fields[middle].end <= index) low = middle + 1;
        else high = middle;
      }
      const field = fields[low];
      if (!field || field.start > index) break;
      containing = field;
      fields = field.children;
    }
    return containing;
  };
  const containingFieldEnd = (index) => {
    const field = containingField(index);
    return field ? field.contentEnd : text.length;
  };
  const possibleLabels = new Map();
  const fieldEnds = new Map();
  const closingQuotes = new Map();
  const recordDelimiter = (index, delimiter) => {
    possibleLabels.set(index, delimiter);
    const quote = delimiter.at(-1);
    // Nested serialization makes apostrophe escape depth ambiguous. Keep
    // requiring an unescaped apostrophe, but index each candidate only once.
    if (quote === "'" && delimiter.length > 1) return;
    const level = quote === "'" ? 0 : quoteLevel(delimiter);
    const key = `${quote}:${level}`;
    if (!closingQuotes.has(key)) closingQuotes.set(key, []);
    closingQuotes.get(key).push({ start: index - delimiter.length, after: index, end: index - 2 ** level });
  };
  const openers = jsonFields.length ? new Map() : quoteOpeners(text, recordDelimiter);
  // An unmatched quote in one JSON string says nothing about another string.
  // Keep the strict fallback within each independently verified boundary.
  for (const { start, end } of jsonFields) {
    const fieldOpeners = quoteOpeners(text.slice(start, end), (index, delimiter) => {
      recordDelimiter(start + index, delimiter);
      fieldEnds.set(start + index, end - 1);
    });
    for (const [index, delimiter] of fieldOpeners) {
      openers.set(start + index, delimiter);
    }
  }
  const closingQuote = (opening, from, bound) => {
    const quote = opening.at(-1);
    const candidates = closingQuotes.get(`${quote}:${quote === "'" ? 0 : quoteLevel(opening)}`);
    if (!candidates) return null;
    let low = 0;
    let high = candidates.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (candidates[middle].start < from) low = middle + 1;
      else high = middle;
    }
    const candidate = candidates[low];
    return candidate && candidate.start < bound ? candidate : null;
  };
  const checkLabelValue = (key, keyStart, labelEnd) => {
    key = roomKey(key);
    if (!isSecretKey(key)) return labelEnd;
    const bound = Math.min(fieldEnds.get(keyStart) ?? text.length, containingFieldEnd(keyStart));
    let start = labelEnd;
    while (start < bound && /[^\S\r\n]/.test(text[start])) start++;
    const assignment = text[start] === '=' || text[start] === ':';
    if (assignment) {
      start++;
      while (start < bound && /[^\S\r\n]/.test(text[start])) start++;
    }
    // Closing Markdown emphasis belongs to the label. Look through it only
    // when a quoted value follows on this line or the next (raw or encoded),
    // keeping the existing bare-value checks.
    const formatting = /^[*_`]+[^\S\r\n]*(?=(?:(?:\r\n|\r|\n|\\+r(?:\\+n)?|\\+n)[^\S\r\n]*)?\\*["'])/.exec(text.slice(start, Math.min(bound, start + 256)))?.[0];
    if (formatting) start += formatting.length;
    let newline = /^(?:\r\n|\r|\n)/.exec(text.slice(start, start + 2))?.[0];
    if (!newline) {
      newline = /^(?:\\+r(?:\\+n)?|\\+n)/.exec(text.slice(start, Math.min(bound, start + 256)))?.[0];
    }
    if (newline) {
      start += newline.length;
      while (start < bound && /[^\S\r\n]/.test(text[start])) start++;
    }
    const opening = /^(\\*["'])/.exec(text.slice(start, Math.min(bound, start + 256)))?.[0];
    // Only a quoted value directly on the next line extends label checking.
    // Ordinary following prose and additional blank lines remain independent.
    if (newline && !opening) return labelEnd;
    const contentStart = start + (opening?.length ?? 0);
    const encodingLevel = opening ? quoteLevel(opening) : 0;
    let quotedEnd = bound;
    let quotedAfter = bound;
    if (opening) {
      // A credential-looking quoted value is one value even across commas,
      // semicolons, braces or lines. Match its quote at the same JSON level;
      // escaped quotes inside it must not expose the remaining characters.
      const close = closingQuote(opening, contentStart, bound);
      if (close) {
        quotedAfter = close.after;
        quotedEnd = close.end;
      }
    }
    // Exclude the closing quote before classifying the value. JSON escapes
    // around that quote are syntax, not a backslash inside the credential.
    let adjacentEnd = opening && quotedAfter < bound
      ? Math.min(unquotedEnd(WORD_END, quotedAfter), bound) : quotedAfter;
    const attachedOpening = opening && quotedAfter < bound
      ? /^(\\*["'])/.exec(text.slice(quotedAfter, Math.min(bound, quotedAfter + 256)))?.[0] : null;
    if (attachedOpening) {
      // An attached quoted suffix remains one value across spaces. Reuse the
      // quote index and the verified field bound instead of scanning its tail.
      const close = closingQuote(attachedOpening, quotedAfter + attachedOpening.length, bound);
      adjacentEnd = close ? Math.min(unquotedEnd(WORD_END, close.after), bound) : bound;
    }
    if (strictAssignments && opening && /["']/.test(text[labelEnd - 1] ?? '')
        && adjacentEnd === quotedAfter && quotedAfter < bound) {
      const lineEnd = Math.min(unquotedEnd(LINE_END, quotedAfter), bound);
      // In strict chat, a quoted label still owns a separate same-line tail.
      // Keep complete values bounded by their line and verified JSON field.
      if (/\S/.test(text.slice(quotedAfter, lineEnd))) adjacentEnd = lineEnd;
    }
    const preview = text.slice(contentStart, Math.min(quotedEnd, contentStart + 256));
    const rawValue = opening ? preview : preview.split(/[\r\n\0]/, 1)[0];
    const field = containingField(contentStart);
    const depth = Math.max(encodingLevel, (field?.depth ?? -1) + 1);
    const value = opening ? quotedClassificationValue(rawValue, depth)
      : field ? bareClassificationValue(rawValue, field.depth + 1) : rawValue;
    // An escaped control remains part of one source value. Decoding it must
    // not hide a credential tail by turning it into a bare-token boundary.
    const completeValue = !!opening || value !== rawValue;
    const redactValue = candidate => (assignment || strictAssignments)
      ? shouldRedact(key, candidate, isSecretKey, completeValue) : roomCredentialValue(candidate, completeValue);
    // Joining a suffix only adds protection. A path-like suffix must not
    // exempt a quoted credential that already qualified on its own.
    const attached = opening && adjacentEnd > quotedAfter
      ? text.slice(quotedAfter, Math.min(adjacentEnd, quotedAfter + 256)) : '';
    const joined = attached ? quotedClassificationValue(preview + attached, depth) : '';
    // An ordinary quoted prefix cannot turn an attached credential into a
    // path. Check its components too, while keeping ordinary path words safe.
    const attachedCredential = attached && quotedClassificationValue(attached, depth).split(/\\+/).some(redactValue);
    const rawCredential = field && value !== rawValue && /^[^\s,;}\0]*["']/.test(rawValue) && redactValue(rawValue);
    if (!redactValue(value) && !rawCredential && !(joined && redactValue(joined)) && !attachedCredential) return labelEnd;
    if (opening) {
      ranges.push({ start: contentStart, end: quotedEnd });
      // Quoting one prefix does not exempt a directly attached suffix.
      // Keep the closing delimiter and verified JSON field boundary intact.
      if (adjacentEnd > quotedAfter) ranges.push({ start: quotedAfter, end: adjacentEnd });
      return adjacentEnd;
    }
    let end;
    end = unquotedEnd(LINE_END, start);
    end = Math.min(end, bound);
    ranges.push({ start, end });
    return end;
  };
  const quotedValues = [];
  const quotedByStart = new Map();
  for (const parser of [quotedKeyValue, structuredQuotedKeyValue].filter(Boolean)) {
    parser.lastIndex = 0;
    for (let match = parser.exec(text); match; match = parser.exec(text)) {
      const secret = match[5] ?? match[6];
      const end = match.index + match[0].length;
      const start = end - secret.length - 2;
      // A quote in a later JSON string cannot close this field's value.
      // Keep both the recorded match and its replacement inside the field.
      const quoted = { start, end: Math.min(end, containingFieldEnd(start) + 1) };
      // Another assignment can start inside this match and continue beyond
      // it. Resume at the value opener so its complete value is checked too.
      parser.lastIndex = quoted.start;
      const labelEnd = !match[2] && quotedLabelEnd(text, openers, match.index + match[1].length, quoted.start, match[4]);
      if (labelEnd) {
        // Resume at the label's end, not at a later quote that the value regex
        // consumed: a real assignment in between still needs its own check.
        checkLabelValue(match[3], match.index + match[1].length, labelEnd);
        parser.lastIndex = labelEnd;
        continue;
      }
      // A multiline quoted value can leave quote pairing ambiguous on its
      // first line. Add protection for the value without exempting the label
      // from any strict checks when its opening quote could not be verified.
      const possibleLabelEnd = !match[2] && quotedLabelEnd(text, possibleLabels, match.index + match[1].length, quoted.start, match[4]);
      if (possibleLabelEnd) checkLabelValue(match[3], match.index + match[1].length, possibleLabelEnd);
      if (!possibleLabelEnd && protectedHeader(match[3], secret)) continue;
      quotedValues.push(quoted);
      quotedByStart.set(quoted.start, quoted);
      if (shouldRedact(match[3], quotedClassificationValue(text.slice(quoted.start + 1, quoted.end - 1)), isSecretKey, true)) {
        ranges.push({ start: quoted.start + 1, end: quoted.end - 1 });
      }
    }
  }
  for (const range of roomUserInfoRanges(text, jsonFields)) ranges.push(range);
  // Scan just the key first so allowed prose never skips a later strict key.
  ASSIGNMENT.lastIndex = 0;
  for (let pair = ASSIGNMENT.exec(text); pair; pair = ASSIGNMENT.exec(text)) {
    const key = roomKey(pair[2]);
    const start = ASSIGNMENT.lastIndex;
    const bound = containingFieldEnd(start);
    if (!isSecretKey(key)) continue;
    const labelEnd = !pair[1] && quotedLabelEnd(text, openers, pair.index, start, pair[3]);
    if (labelEnd) {
      checkLabelValue(key, pair.index, labelEnd);
      ASSIGNMENT.lastIndex = labelEnd;
      continue;
    }
    const possibleLabelEnd = !pair[1] && quotedLabelEnd(text, possibleLabels, pair.index, start, pair[3]);
    if (possibleLabelEnd) checkLabelValue(key, pair.index, possibleLabelEnd);
    else if (protectedHeader(key, text.slice(start, start + 64))) continue;
    else if (AMBIGUOUS.test(key)) checkLabelValue(key, pair.index, start);
    const raw = text.slice(start, Math.min(bound, start + 256)).split(/[\r\n\0]/, 1)[0];
    const field = containingField(start);
    const candidate = field ? bareClassificationValue(raw, field.depth + 1) : raw;
    // Decoding can split an attached quoted segment into shorter words. Keep
    // its source classification too, while ordinary encoded prose still uses
    // decoded line boundaries.
    const credential = AMBIGUOUS.test(key) && (roomCredentialValue(candidate, true)
      || (field && candidate !== raw && /^[^\s,;}\0]*["']/.test(raw) && roomCredentialValue(raw, true)));
    if (AMBIGUOUS.test(key) && !strictAssignments && !credential) continue;
    const quoted = quotedByStart.get(start);
    if (quoted) {
      const end = Math.min(unquotedEnd(BARE_VALUE, quoted.end), bound);
      // Preserve quotes around a complete value, but also protect any extra
      // text after the closing quote, as the normal publication rules do.
      ranges.push(text.slice(quoted.end, end).trim()
        ? { start, end }
        : { start: start + 1, end: quoted.end - 1 });
      continue;
    }
    let end;
    if ((!AMBIGUOUS.test(key) || credential) && !/^["'|>]/.test(text.slice(start, start + 1))) {
      end = unquotedEnd(LINE_END, start);
    } else {
      end = unquotedEnd(BARE_VALUE, start);
    }
    end = Math.min(end, bound);
    ranges.push({ start, end });
    // Keep finding keys inside this value: a nested password can extend past
    // its comma boundary. Cached ends avoid rescanning the same remaining text.
  }
  secretCliFlag.lastIndex = 0;
  for (let match = secretCliFlag.exec(text); match; match = secretCliFlag.exec(text)) {
    const [, boundary, flag, separator, secret] = match;
    const start = match.index + boundary.length + flag.length + separator.length;
    const bound = containingFieldEnd(start);
    const opening = /^(\\*["'])/.exec(text.slice(start, Math.min(bound, start + 256)))?.[0];
    const contentStart = start + (opening?.length ?? 0);
    const end = opening
      ? closingQuote(opening, contentStart, bound)?.end ?? bound
      : Math.min(start + secret.length, bound);
    // The regex can consume neighbouring JSON fields or another flag inside
    // a quoted value. Resume after this flag so those candidates get checked.
    secretCliFlag.lastIndex = contentStart;
    const inner = text.slice(contentStart, Math.min(end, contentStart + 256));
    const field = containingField(contentStart);
    // Apostrophes are not escaped by JSON, so their delimiter alone cannot
    // reveal the containing string's encoding depth.
    const value = opening ? quotedClassificationValue(inner, Math.max(quoteLevel(opening), (field?.depth ?? -1) + 1))
      : field ? quotedClassificationValue(inner, field.depth + 1) : inner;
    // The CLI matcher already bounded this complete token by source
    // whitespace. Commas, semicolons and braces remain part of its value.
    const key = flag.replace(/^-+/, '');
    if (/^cookie$/i.test(key) && !opening && !ordinaryCliReference(value)) {
      const next = /^[ \t]+([^\s]+)/.exec(text.slice(end, Math.min(bound, end + 256)));
      if (next && roomCredentialValue(next[1], true)) {
        const nextStart = end + next[0].length - next[1].length;
        ranges.push({ start: nextStart, end: nextStart + next[1].length });
      }
    }
    if (!(strictAssignments && isSecretKey(key) && !ordinaryCliReference(value))
        && !shouldRedactRoomKey(key, value, isSecretKey, true)) continue;
    ranges.push({ start: contentStart, end });
  }
  if (!strictAssignments) {
    for (const range of extraRoomSecretRanges(text, { isSecretKey, credentialValue: roomCredentialValue, fieldEnd: containingFieldEnd })) ranges.push(range);
  }
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const range of ranges) {
    // No credential characters exist in an empty assignment. Inserting a
    // marker there can turn a harmless label into a new apparent value.
    if (range.start === range.end) continue;
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  let output = '';
  let through = 0;
  for (const { start, end } of merged) {
    output += text.slice(through, start) + `[REDACTED:secret-key:${secretMarker(text.slice(start, end))}]`;
    through = end;
  }
  return output + text.slice(through);
}
