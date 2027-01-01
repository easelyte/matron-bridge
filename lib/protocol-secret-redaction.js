import { roomCredentialValue } from './room-text-redaction.js';

const HEADERS = /(?<![A-Za-z0-9_.-])(["']?)(authorization|proxy-authorization|cookie|set-cookie)\1[ \t]*:[ \t]*/gi;
const COOKIE_PAIR = /^[\w.!#$%&*+^|~-]+[ \t]*=/;
const MULTIWORD_PARAMETER = /\$\{(?:!?[A-Za-z_][A-Za-z0-9_]*\[@\]|![A-Za-z_][A-Za-z0-9_]*@|@)/y;
// Options that own a separate argument: https://curl.se/docs/manpage.html
const CURL_VALUE_OPTIONS = new Set(`
abstract-unix-socket alt-svc aws-sigv4 cacert capath cert cert-type ciphers config connect-timeout
connect-to continue-at cookie cookie-jar create-file-mode crlfile curves data data-ascii data-binary
data-raw data-urlencode delegation dns-interface dns-ipv4-addr dns-ipv6-addr dns-servers doh-url
dump-header ech egd-file engine etag-compare etag-save expect100-timeout form form-string ftp-account
ftp-alternative-to-user ftp-method ftp-port ftp-ssl-ccc-mode happy-eyeballs-timeout-ms haproxy-clientip
header help hostpubmd5 hostpubsha256 hsts httpsig-algo httpsig-headers httpsig-key httpsig-keyid
interface ip-tos ipfs-gateway json keepalive-cnt keepalive-time key key-type knownhosts krb libcurl
limit-rate local-port login-options mail-auth mail-from mail-rcpt max-filesize max-redirs max-time
netrc-file noproxy oauth2-bearer output output-dir parallel-max parallel-max-host pass pinnedpubkey
preproxy proto proto-default proto-redir proxy proxy-cacert proxy-capath proxy-cert proxy-cert-type
proxy-ciphers proxy-crlfile proxy-header proxy-key proxy-key-type proxy-pass proxy-pinnedpubkey
proxy-service-name proxy-tls13-ciphers proxy-tlsauthtype proxy-tlspassword proxy-tlsuser proxy-user
proxy1.0 pubkey quote random-file range rate referer request request-target resolve retry retry-delay
retry-max-time sasl-authzid service-name sigalgs socks4 socks4a socks5 socks5-gssapi-service
socks5-hostname speed-limit speed-time ssl-sessions stderr telnet-option tftp-blksize time-cond tls-max
tls13-ciphers tlsauthtype tlspassword tlsuser trace trace-ascii trace-config unix-socket upload-file
upload-flags url url-query user user-agent variable vlan-priority write-out
`.trim().split(/\s+/));

function curlValueOption(value) {
  if (value.startsWith('--')) {
    const option = /^--([a-z0-9.-]+)(=|$)/.exec(value);
    if (!option) return null;
    // Variable expansion changes the argument, not which option owns it.
    // Keep offsets in the original spelling, including the expand- prefix.
    const name = option[1].replace(/^expand-/, '');
    if (!CURL_VALUE_OPTIONS.has(name)) return null;
    return {
      kind: name === 'cookie' ? 'cookie' : /^(?:user|proxy-user)$/.test(name) ? 'login' : 'other',
      offset: option[2] ? option[0].length : value.length,
    };
  }
  if (!value.startsWith('-')) return null;
  // An argument-taking option owns the rest of its short-option word.
  // In particular, the U in -HUser-Agent is header data, not a flag.
  for (let at = 1; at < value.length; at++) {
    const option = value[at];
    if (!'AbcCdDeEFHhKmoPQrTtUuwXxyYz'.includes(option)) continue;
    return { kind: /[uU]/.test(option) ? 'login' : option === 'b' ? 'cookie' : 'other', offset: at + 1 };
  }
  return null;
}

function closingQuote(text, start, end, quote) {
  for (let index = start; index < end; index++) {
    if (text[index] === '\\') index++;
    else if (text[index] === quote) return index;
  }
  return end;
}

function quoteLookup(text) {
  const single = new Uint32Array(text.length + 1);
  const double = new Uint32Array(text.length + 1);
  // Mark only unescaped quotes, then index the next one for each offset.
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '\\') index++;
    else if (text[index] === "'") single[index] = 1;
    else if (text[index] === '"') double[index] = 1;
  }
  let nextSingle = text.length;
  let nextDouble = text.length;
  for (let index = text.length; index >= 0; index--) {
    if (single[index]) nextSingle = index;
    if (double[index]) nextDouble = index;
    single[index] = nextSingle;
    double[index] = nextDouble;
  }
  return (start, quote) => (quote === "'" ? single : double)[start];
}

function credentialContinuationEnd(text, lineEnd, close, findLineEnd, findCredentialEnd, bound) {
  // Judge the text crossing the boundary, not an identifier in the preceding
  // prose. Keep the end of every credential-like line in the bounded preview,
  // so detecting a later credential also extends protection through it.
  const newline = /^(?:\r\n|[\r\n])/.exec(text.slice(lineEnd, lineEnd + 2))?.[0];
  if (!newline) return lineEnd;
  const previewStart = lineEnd + newline.length;
  const preview = text.slice(previewStart, Math.min(close, lineEnd + 257));
  const lines = [...preview.matchAll(/[^\r\n\0]+/g)];
  const first = lines[0];
  const next = preview.split(/[\r\n\0]/, 1)[0].trim();
  const credential = value => value && (!/\S[ \t]+\S/.test(value)
    || /^(?:Bearer|Basic)\s+\S+$/i.test(value)) && roomCredentialValue(value, true);
  let end = lineEnd;
  if (credential(next) || (close < text.length && next && !/\s/.test(next))) {
    end = previewStart + first.index + first[0].length;
  }
  for (const line of lines) {
    if (roomCredentialValue(line[0], true)) end = previewStart + line.index + line[0].length;
  }
  // A multiline quoted prefix can end before the actual credential. Its
  // same-line tail still belongs to the header, independently of the prefix.
  if (close < text.length && close - lineEnd < 256) {
    const tail = text.slice(close + 1, close + 257).split(/[\r\n\0]/, 1)[0].trim();
    if (credential(tail)) end = Math.max(end, close);
  }
  // Classification is bounded, but a credential reaching the preview's edge
  // still occupies its whole line. A shared index avoids rescanning that line.
  if (end === lineEnd + 257 && end < close) end = Math.min(close, findLineEnd(end));
  // Verified JSON fields retain distant credentials too. Query only this
  // header's range, so another header cannot hide or extend its continuation.
  if (findCredentialEnd) end = Math.max(end, findCredentialEnd(lineEnd, Math.min(close, bound)));
  return end;
}

function multilineHeaderEnd(text, start, lineEnd, scanEnd, findClose, findLineEnd, findCredentialEnd, nextHeader, structured) {
  const nextLine = /[\r\n\0]|$/g;
  const sameLineClosers = new Set();
  const continuationEndAt = (from, close) => credentialContinuationEnd(text, from, close,
    findLineEnd, structured ? findCredentialEnd : null, nextHeader?.index ?? text.length);
  for (let index = start; index < Math.min(lineEnd, scanEnd); index++) {
    if (text[index] === '\\') { index++; continue; }
    if (text[index] !== '"' && text[index] !== "'") continue;
    const close = findClose(index + 1, text[index]);
    const preview = text.slice(index + 1, index + 257);
    // A contraction can make a real opener look like its closing apostrophe.
    // Reconsider that boundary only for an attached credential-shaped value.
    // Whitespace before a newline can also belong to a real opener. Check
    // only its quoted content, so a later independent quoted ID is excluded.
    const spaced = /^[ \t]+[\r\n]/.test(preview);
    const candidate = spaced ? text.slice(index + 1, Math.min(close, index + 257)) : preview;
    const spacedProse = spaced && /\S[ \t]+\S/.test(candidate);
    if (sameLineClosers.delete(index) && (/^[\r\n]/.test(preview) || spacedProse
        || !roomCredentialValue(candidate, true))) {
      // A verified JSON field keeps later credential-shaped lines inside the
      // value. Raw complete headers still leave following lines independent.
      if (findCredentialEnd) lineEnd = Math.max(lineEnd, findCredentialEnd(lineEnd, nextHeader?.index ?? text.length));
      else if (structured && close === text.length && /^[\r\n]/.test(preview)) {
        lineEnd = continuationEndAt(lineEnd, close);
      }
      continue;
    }
    // Contractions and possessives do not open multiline values. An attached
    // quoted credential can have the same spelling boundary, so retain that
    // interpretation only when a bounded preview actually looks secret.
    if (text[index] === "'" && /[A-Za-z]/.test(text[index - 1] ?? '')
        && /[A-Za-z]/.test(text[index + 1] ?? '')
        && !roomCredentialValue(preview, true)) continue;
    const continuationEnd = close === text.length ? continuationEndAt(lineEnd, close) : lineEnd;
    if (close === text.length && continuationEnd === lineEnd) continue;
    if (close >= lineEnd) {
      const prefix = text.slice(start, Math.min(index, start + 256));
      const labelCloser = nextHeader?.[1] && index === nextHeader.index + nextHeader[2].length + 1;
      const labelTail = labelCloser ? text.slice(index + 1, Math.min(lineEnd, index + 257)).replace(/^:[ \t]*/, '') : '';
      const contraction = text[index] === "'" && /[A-Za-z]/.test(text[index - 1] ?? '')
        && /^(?:s|t|re|ve|ll|d|m)\b/.test(text.slice(index + 1, index + 10));
      const parameter = /(?:^|[,;\s])[A-Za-z][A-Za-z0-9_-]*[ \t]*=[ \t]*$/.test(text.slice(Math.max(start, index - 256), index));
      const prosePrefix = !parameter && /\s/.test(prefix.trim()) && /\b(?:the|a|an|is|said|says|not|this|that)\b/i.test(prefix);
      const ambiguous = (labelCloser && /\S[ \t]+\S/.test(labelTail)) || contraction || prosePrefix;
      if (ambiguous && close < text.length && continuationEndAt(lineEnd, close) === lineEnd) continue;
      if (close === text.length) {
        lineEnd = continuationEnd;
        continue;
      }
      nextLine.lastIndex = close + 1;
      lineEnd = nextLine.exec(text).index;
      index = close;
    } else {
      // A prose apostrophe may pair inside a different quoted segment.
      // Check intervening openers and require the credential check above
      // before reusing this boundary. Each quote style scans disjoint spans.
      sameLineClosers.add(close);
    }
  }
  return lineEnd;
}

function cookieHeaderValue(value) {
  if (COOKIE_PAIR.test(value.replace(/^["']/, ''))) return true;
  if (!/^["']/.test(value)) return false;
  const end = closingQuote(value, 1, value.length, value[0]);
  // A quoted prefix does not hide subsequent cookie pairs on the same line.
  return end < value.length && COOKIE_PAIR.test(value.slice(end + 1).replace(/^[ \t]*;[ \t]*/, ''));
}

function substitutionWidth(text, index, quote = '') {
  if (quote === "'") return 0;
  if (text[index] === '`') return 1;
  return text[index + 1] === '(' && (text[index] === '$' || (!quote && /[<>]/.test(text[index]))) ? 2 : 0;
}

// Cache each nested substitution's end during one walk of its outer span.
// Parent commands can skip its syntax while nested curl commands are checked
// separately, without reparsing every enclosing suffix.
function substitutionLookup(text) {
  const ends = new Map();
  const keyword = /[A-Za-z_][A-Za-z0-9_]*/y;
  const makeFrame = start => ({ start, quote: '', close: text[start] === '`' ? '`' : ')', cases: [], commandStart: true });
  return start => {
    if (ends.has(start)) return ends.get(start);
    const stack = [makeFrame(start)];
    for (let index = start + substitutionWidth(text, start); index < text.length; index++) {
      const frame = stack.at(-1);
      const ch = text[index];
      if (ch === '\\' && frame.quote !== "'") { index++; continue; }
      if (!frame.quote) {
        const clause = frame.cases.at(-1);
        if (clause?.phase === 'pattern' && ch === '(') {
          if (clause.depth || /[?*+@!]/.test(text[index - 1] ?? '')) clause.depth++;
          continue;
        }
        if (clause?.phase === 'pattern' && ch === ')') {
          if (clause.depth) { clause.depth--; continue; }
          clause.phase = 'body'; frame.commandStart = true; continue;
        }
        if (clause?.phase === 'body' && ch === ';' && /[;&]/.test(text[index + 1] ?? '')) {
          clause.phase = 'pattern';
          index += text.startsWith(';;&', index) ? 2 : 1;
          frame.commandStart = true;
          continue;
        }
        // A case-pattern ')' belongs to its clause, not to the surrounding
        // substitution. Track nested case clauses without reparsing suffixes.
        if (/[A-Za-z_]/.test(ch) && (index === frame.start + 2 || /[\s;|&()]/.test(text[index - 1] ?? ''))) {
          keyword.lastIndex = index;
          const word = keyword.exec(text)[0];
          if (word === 'in' && clause?.phase === 'subject') clause.phase = 'pattern';
          else if (word === 'esac' && clause && (frame.commandStart || clause.phase === 'pattern')) frame.cases.pop();
          else if (word === 'case' && frame.commandStart && (!clause || clause.phase === 'body')) frame.cases.push({ phase: 'subject', depth: 0 });
          frame.commandStart = /^(?:then|do|else)$/.test(word);
          index += word.length - 1;
          continue;
        }
        if (/[;|&{\r\n]/.test(ch)) frame.commandStart = true;
      }
      if (ch === frame.close && (frame.close === '`' || !frame.quote)) {
        const result = { end: index + 1, closed: true };
        ends.set(stack.pop().start, result);
        if (!stack.length) return result;
        continue;
      }
      const width = substitutionWidth(text, index, frame.quote);
      if (width) {
        stack.push(makeFrame(index)); index += width - 1; continue;
      }
      if (frame.quote) {
        if (ch === frame.quote) frame.quote = '';
      } else if (ch === '"' || ch === "'") frame.quote = ch;
      else if (ch === '(') stack.push(makeFrame(index));
    }
    const result = { end: text.length, closed: false };
    for (const frame of stack) ends.set(frame.start, result);
    return result;
  };
}

function shellSeparator(text, index) {
  const ch = text[index];
  // Descriptor duplication and combined output redirection do not end a
  // command. A standalone ampersand still does.
  if (ch === '&' && (/[<>]/.test(text[index - 1] ?? '') || text[index + 1] === '>')) return false;
  // Pasted URLs and form data often contain an unquoted ampersand. Retain
  // their later login protection; spaced '&' and '&&' still end commands.
  if (ch === '&' && /[^\s&;|()]/.test(text[index - 1] ?? '') && /[^\s&;|()]/.test(text[index + 1] ?? '')) return false;
  return /[\r\n;|&()`]/.test(ch);
}

function* shellWordIterator(line, startAt = 0, firstOnly = false, command = false) {
  let index = startAt;
  const limit = command ? command.end : line.length;
  while (index < limit) {
    if (command.restartAt !== undefined && index >= command.restartAt) break;
    if (command.curl && /[;&|()]/.test(line[index])
        && !(line[index] === '&' && line[index + 1] === '>')) {
      // Pasted curl lines can contain punctuation followed by more arguments,
      // not just an immediate option. Keep login protection through the line
      // rather than guessing whether the next word is an argument or command.
      // Newlines and Markdown boundaries still end this continuation.
      let next = index;
      while (next < limit && /[;&|() \t]/.test(line[next])) next++;
      index = next;
      continue;
    }
    if (command && shellSeparator(line, index) && !(line[index] === '`' && !command.backtickWrapped
      && command.findSubstitution(index).closed && command.findSubstitution(index).end <= limit)) break;
    if (/\s/.test(line[index])) { index++; continue; }
    // Shell removes an unquoted continuation before the next word begins.
    // Do not let it consume an option argument as an artificial empty word.
    if (line[index] === '\\' && line[index + 1] === '\n') { index += 2; continue; }
    if (line[index] === '\\' && line[index + 1] === '\r' && line[index + 2] === '\n') { index += 3; continue; }
    const start = index;
    const redirect = command ? /^(?:[0-9]*(?:[<>]&|>\||>>?|<>|<<<?|<)|&>>?)/.exec(line.slice(start, start + 32))?.[0] : null;
    let quote = '';
    let value = '';
    let dynamic = false;
    let expansion = false;
    let splitExpansion = false;
    let completeCredential = false;
    const positions = [];
    while (index < limit) {
      if (!quote && !completeCredential && command.restartAt !== undefined && index >= command.restartAt) {
        const option = command.preserveCredentialWords && curlValueOption(value);
        completeCredential = option && option.kind !== 'other' && option.offset < value.length;
        if (!completeCredential) break;
      }
      const ch = line[index];
      const width = command && substitutionWidth(line, index, quote);
      if (width && (ch !== '`' || !command.backtickWrapped)) {
        const substitution = command.findSubstitution(index);
        // A lone backtick can close a Markdown command. Only a balanced pair
        // inside this command is a substitution whose arguments continue.
        if (ch !== '`' || (substitution.closed && substitution.end <= limit)) {
          command.nested(index + width, Math.min(limit, substitution.end - (substitution.closed ? 1 : 0)));
          positions.push(index); value += '\0'; dynamic = true;
          expansion = true;
          splitExpansion ||= !quote;
          index = Math.min(limit, substitution.end);
          if (command.restartAt !== undefined && index > command.restartAt) command.restartAt = command.nextCommandAt(index);
          continue;
        }
      }
      // A redirect after an option name ends that word before its argument.
      // Quoted/escaped characters and attached values keep their boundaries.
      if (!quote && command && index > start && (ch === '<' || ch === '>' || (ch === '&' && line[index + 1] === '>'))
        && !(redirect && index < start + redirect.length)
        && value.length <= 64 && /^-{1,2}[A-Za-z0-9][-A-Za-z0-9]*$/.test(value)) break;
      if (!quote && command && index > start && /[&;]/.test(ch)) {
        // Keep embedded URL/form ampersands in their word. At a boundary the
        // outer loop decides whether more curl arguments follow. Each run is
        // visited at most twice, without repeatedly scanning a shared suffix.
        let end = index + 1;
        while (end < limit && /[&;]/.test(line[end])) end++;
        const embedded = ch === '&' && end < limit && !/[\s;|()`]/.test(line[end]);
        if (embedded) {
          while (index < end) { positions.push(index); value += line[index++]; }
          continue;
        }
      }
      // The pipe in a recognized clobber redirect is part of its operator,
      // not a command boundary. Keep it and the target in the same word.
      const redirectOperator = redirect && index < start + redirect.length;
      if (!quote && (/\s/.test(ch) || (command && !redirectOperator && shellSeparator(line, index)))) break;
      if (ch === '\\' && quote !== "'" && index + 1 < line.length) {
        if (line[index + 1] === '\n') { index += 2; continue; }
        if (line[index + 1] === '\r' && line[index + 2] === '\n') { index += 3; continue; }
        if (command) positions.push(index);
        value += line[index + 1]; index += 2; continue;
      }
      if (command && ch === '$' && quote !== "'" && /[A-Za-z0-9_@*#?$!{('"-]/.test(line[index + 1] ?? '')) {
        expansion = true;
        splitExpansion ||= !quote;
        // Quoted positional/array @ expansions also emit separate arguments.
        // The sticky match examines only this parameter, not the whole suffix.
        if (quote && !splitExpansion) {
          MULTIWORD_PARAMETER.lastIndex = index;
          splitExpansion = line[index + 1] === '@' || MULTIWORD_PARAMETER.test(line);
        }
      }
      if (ch === quote) {
        quote = '';
        // A curl word inside a quoted argument is data. Resume command
        // discovery only after the closing quote, preserving this argument
        // and the options that follow it. Every curl occurrence still gets
        // its own scan, so an earlier prose mention cannot hide a later one.
        if (command.restartAt !== undefined && index >= command.restartAt) {
          command.restartAt = command.nextCommandAt(index + 1);
        }
      }
      else if (!quote && (ch === '"' || ch === "'")) quote = ch;
      else { if (command) positions.push(index); value += ch; }
      index++;
    }
    yield { start, end: index, raw: line.slice(start, index), value, positions, dynamic, expansion, splitExpansion, redirect };
    if (firstOnly) break;
  }
  return index;
}

function shellWords(...args) {
  return [...shellWordIterator(...args)];
}

function shellWordEnds(text) {
  const outside = new Uint32Array(text.length + 1);
  const single = new Uint32Array(text.length + 1);
  const double = new Uint32Array(text.length + 1);
  outside[text.length] = single[text.length] = double[text.length] = text.length;
  // Each suffix has three possible shell quote states. Index their word ends
  // once, rather than reparsing one long argument for every nested header.
  for (let index = text.length - 1; index >= 0; index--) {
    const ch = text[index];
    single[index] = ch === "'" ? outside[index + 1] : single[index + 1];
    if (ch === '\\' && index + 1 < text.length) {
      const next = index + (text[index + 1] === '\r' && text[index + 2] === '\n' ? 3 : 2);
      outside[index] = outside[next];
      double[index] = double[next];
    } else {
      outside[index] = /\s/.test(ch) ? index
        : ch === "'" ? single[index + 1] : ch === '"' ? double[index + 1] : outside[index + 1];
      double[index] = ch === '"' ? outside[index + 1] : double[index + 1];
    }
  }
  return outside;
}

function headerOptionChecker(text) {
  let scanned = 0;
  let wordStart = 0;
  let rejectedStart = -1;
  return quoteStart => {
    let end = quoteStart;
    while (end > 0) {
      const whitespaceEnd = end;
      while (end > 0 && /\s/.test(text[end - 1])) end--;
      if (text[end - 1] !== '\\' || !/[\r\n]/.test(text.slice(end, whitespaceEnd))) break;
      end--;
    }
    // Header matches advance through the text. Locate each raw word once,
    // rather than walking the same long prefix backwards for every label.
    while (scanned < end) {
      if (/\s/.test(text[scanned])) wordStart = scanned + 1;
      scanned++;
    }
    if (rejectedStart === wordStart) return false;
    // Decode only the immediately preceding option. Earlier prose quotes must
    // not change its meaning; shell quoting can split even the option itself.
    const option = shellWords(text.slice(wordStart, end))[0]?.value ?? '';
    const valid = /^(?:-[A-Za-z]*H|--header)=?$/.test(option);
    // A later header in this same raw word necessarily adds the previous
    // header's colon to the prefix, so a rejected option cannot become valid.
    if (!valid) rejectedStart = wordStart;
    return valid;
  };
}

// These formats declare credentials independently of how random their values
// look. Check them before generic assignments split on commas or semicolons.
export function redactProtocolSecrets(text, secretMarker, generatedMarkers, { structured = false } = {}) {
  const ranges = [];
  let coveredEnd = 0;
  const trimmedEnds = new Map();
  let lineEnd = 0;
  const headerOptionBefore = headerOptionChecker(text);
  HEADERS.lastIndex = 0;
  const headers = [...text.matchAll(HEADERS)].filter(match => {
    if (!/cookie$/i.test(match[2])) return true;
    const start = match.index + match[0].length;
    return cookieHeaderValue(text.slice(start, start + 256).split(/[\r\n\0]/, 1)[0]);
  });
  const findClose = headers.length > 1 ? quoteLookup(text)
    : (start, quote) => closingQuote(text, start, text.length, quote);
  let lineEnds;
  const findLineEnd = start => {
    if (!lineEnds) {
      lineEnds = new Uint32Array(text.length + 1);
      let end = text.length;
      for (let index = text.length; index >= 0; index--) {
        if (/[\r\n\0]/.test(text[index] ?? '')) end = index;
        lineEnds[index] = end;
      }
    }
    return lineEnds[start];
  };
  let credentialLines;
  const findCredentialEnd = (start, bound) => {
    if (!credentialLines) {
      credentialLines = [];
      for (const line of text.matchAll(/[^\r\n\0]+/g)) {
        if (line[0].length >= 8 && roomCredentialValue(line[0], true)) {
          credentialLines.push({ start: line.index, end: line.index + line[0].length });
        }
      }
    }
    let low = 0;
    let high = credentialLines.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (credentialLines[middle].start < bound) low = middle + 1;
      else high = middle;
    }
    const last = credentialLines[low - 1];
    return last && last.start > start ? Math.min(last.end, bound) : start;
  };
  let wordEnds;
  const wordEndAt = start => headers.length > 1
    ? (wordEnds ??= shellWordEnds(text))[start] : shellWords(text, start, true)[0]?.end;
  for (let headerIndex = 0; headerIndex < headers.length; headerIndex++) {
    const match = headers[headerIndex];
    const nextHeader = headers[headerIndex + 1];
    // A quoted label can also contain a multiline value's opening boundary.
    // Include both label quotes while keeping each later value independent.
    const scanEnd = nextHeader
      ? nextHeader.index + (nextHeader[1] ? nextHeader[2].length + 2 : 0) : text.length;
    let start = match.index + match[0].length;
    if (start >= lineEnd) {
      const tail = /[\r\n\0]|$/g;
      tail.lastIndex = start;
      lineEnd = tail.exec(text).index;
    }
    const wrapperQuote = !match[1] && /["']/.test(text[match.index - 1] ?? '') ? text[match.index - 1] : '';
    // The quote can enclose the whole header or just its value. Both forms
    // can span lines; masking only the first line would expose the tail.
    const quote = wrapperQuote || (/^["']$/.test(text[start] ?? '') ? text[start] : '');
    const quoteStart = wrapperQuote ? match.index - 1 : start;
    if (quote && !wrapperQuote) start++;
    let end = quote ? findClose(start, quote) : lineEnd;
    let suffix = '';
    // A separated value is outside an unquoted header option's argument.
    // Only an enclosing quote or an attached value gives that argument a bound.
    const headerArgument = quote && headerOptionBefore(wrapperQuote ? quoteStart : match.index)
      && (wrapperQuote || !/[ \t]$/.test(match[0]));
    if (quote && end < text.length && text[end] === quote) {
      const afterQuote = end + 1;
      // Begin at this header's opening quote. A quote in earlier prose must
      // not shift the shell segments used to bound this credential.
      // An empty quoted label is prose unless it is an actual header option.
      // Replacing its closing quote would hide the label from later checks.
      const wordEnd = (text.slice(start, end).trimStart() || headerArgument) && wordEndAt(quoteStart);
      if (wordEnd > end + 1) {
        // A shell joins adjacent quoted and unquoted pieces. Mask the entire
        // argument while retaining a closing delimiter for the initial quote.
        end = wordEnd;
        if (text[end - 1] === quote) end--;
        else suffix = quote;
      }
      if (!wrapperQuote && !headerArgument) {
        let valueEnd = lineEnd;
        if (afterQuote > lineEnd) {
          const tail = /[\r\n\0]|$/g;
          tail.lastIndex = afterQuote;
          valueEnd = tail.exec(text).index;
        }
        // Only a complete quoted value bounds a raw header. A quoted prefix
        // with more content still requires the rest of its line to be checked.
        // An attached multiline shell segment may already extend farther.
        if (valueEnd > end && /\S/.test(text.slice(afterQuote, valueEnd))) {
          end = valueEnd;
          suffix = quote;
        }
      }
    }
    if (!wrapperQuote && !headerArgument) {
      // A quoted segment can begin after a scheme, bare word or empty quote.
      // Extend only when it crosses this line; a complete header leaves the
      // following line independent. Later headers inspect their own openers,
      // even when this header's range already overlaps their labels.
      // Preserve the structured assignment's full reach only for a directly
      // double-quoted authorization value. Scheme-prefixed and single-quoted
      // values retain their existing independent-line handling.
      const distantCredential = structured && quote === '"' && /authorization$/i.test(match[2]) ? findCredentialEnd : null;
      const multilineEnd = multilineHeaderEnd(text, quoteStart, lineEnd, scanEnd, findClose, findLineEnd, distantCredential, nextHeader, structured);
      if (multilineEnd > lineEnd && multilineEnd > end) {
        end = multilineEnd;
        suffix = quote;
      }
    }
    if (!trimmedEnds.has(end)) {
      let trimmed = end;
      while (trimmed > 0 && /\s/.test(text[trimmed - 1])) trimmed--;
      trimmedEnds.set(end, trimmed);
    }
    end = Math.max(start, trimmedEnds.get(end));
    if (end > start) ranges.push({ start, end, suffix });
    coveredEnd = Math.max(coveredEnd, end);
    if (coveredEnd === text.length) break;
  }
  // Start shell parsing at the command itself: an apostrophe in preceding
  // prose must not put every later argument into an inherited quote state.
  const commands = [...text.matchAll(/(?<![\w.-])curl(?=[\s"'`]|\\\r?\n|$)/g)];
  const nextCommandIndex = start => {
    let low = 0;
    let high = commands.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (commands[middle].index < start) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const nextCommandAt = start => commands[nextCommandIndex(start)]?.index;
  const pending = [];
  const findSubstitution = substitutionLookup(text);
  const nestedStarts = new Set();
  const queueSubstitution = (start, end) => {
    if (nestedStarts.has(start)) return;
    nestedStarts.add(start);
    pending.push({ start, end });
  };
  const maskArgument = (word, argument, offset, attached) => {
    let start = attached ? word.positions[offset] : argument.start;
    let end = argument.end;
    const quote = /^["']$/.test(text[start] ?? '') ? text[start]
      : attached && /^["']$/.test(text[start - 1] ?? '') ? text[start - 1] : '';
    if (text[start] === quote) start++;
    if (quote && text[end - 1] === quote) end--;
    ranges.push({ start, end });
  };
  // Inspect every command independently. A quoted earlier mention may pair
  // with a later quote or backtick, but cannot own that later command's scan.
  // Restart ordinary words at the next command; cached substitutions skip
  // their contents here and are checked once below.
  for (let index = 0; index < commands.length; index++) {
    const match = commands[index];
    let start = match.index + match[0].length;
    if (/^["']$/.test(text[match.index - 1] ?? '') && text[start] === text[match.index - 1]) start++;
    const words = shellWordIterator(text, start, false, {
      end: text.length, findSubstitution, nested: queueSubstitution, nextCommandAt, curl: true,
      backtickWrapped: text[match.index - 1] === '`', restartAt: commands[index + 1]?.index,
    });
    while (!words.next().done) { /* Discover substitutions without consuming option state. */ }
  }
  // Preserve complete emitted login words, including credentials containing
  // curl. Each substitution is queued once, and skips its nested children.
  for (const frame of pending) {
    let start = frame.start;
    while (start < frame.end) {
      const words = shellWordIterator(text, start, false, {
        end: frame.end, findSubstitution, nested: queueSubstitution,
      });
      let result;
      let login;
      while (!(result = words.next()).done) {
        const word = result.value;
        if (login && (word.dynamic || word.value.includes(':'))) maskArgument(login, word, 0, false);
        login = null;
        const option = curlValueOption(word.value);
        if (option?.kind !== 'login') continue;
        const attached = option.offset < word.value.length || (word.value.startsWith('--') && word.value.includes('='));
        if (!attached) login = word;
        else if (word.dynamic || word.value.slice(option.offset).includes(':')) maskArgument(word, word, option.offset, true);
      }
      start = (result.value ?? frame.end) + 1;
    }
  }
  let curlCoveredThrough = 0;
  const scannedWords = new Set();
  const redirectedCommands = new Set();
  for (let index = 0; index < commands.length; index++) {
    const match = commands[index];
    if (match.index < curlCoveredThrough || redirectedCommands.has(index)) continue;
    let startAt = match.index + match[0].length;
    if (/^["']$/.test(text[match.index - 1] ?? '') && text[startAt] === text[match.index - 1]) startAt++;
    const scan = {
      end: text.length, findSubstitution, nextCommandAt, curl: true, backtickWrapped: text[match.index - 1] === '`',
      restartAt: commands[index + 1]?.index, preserveCredentialWords: true,
      // The discovery pass already indexed these nested commands.
      nested() {},
    };
    const words = shellWordIterator(text, startAt, false, scan);
    // Read words only as needed. In particular, stop at this command's
    // end-of-options marker before consuming a later Markdown code span.
    let lookahead;
    const peekWord = (complete = false) => {
      if (!lookahead) {
        // Credential arguments can contain the word curl. Keep their full
        // range even when ordinary words restart at the next command.
        const restartAt = scan.restartAt;
        if (complete) scan.restartAt = undefined;
        const result = words.next();
        // A curl token inside the argument is data even if that argument is
        // not secret. A candidate starting at the next curl token is still
        // a command boundary, which keeps repeated "curl -u" scans linear.
        if (complete) scan.restartAt = !result.done && result.value.start < restartAt && result.value.end > restartAt
          ? nextCommandAt(result.value.end) : restartAt;
        if (!result.done) lookahead = result.value;
      }
      return lookahead;
    };
    const takeWord = (kind = 'other') => {
      const complete = kind !== 'other';
      for (let word; (word = peekWord(complete));) {
        lookahead = undefined;
        if (!word.redirect) return word;
        // Shell redirections are removed before curl receives its arguments,
        // including when they occur between an option and its value.
        let target = word;
        if (word.raw.length === word.redirect.length) {
          target = peekWord(true);
          lookahead = undefined;
          // Even a target literally named curl belongs to the redirection.
          if (target && scan.restartAt !== undefined && target.end > scan.restartAt) scan.restartAt = nextCommandAt(target.end);
        }
        // A target word is data even when it contains curl. Remember only
        // those matches, so later real commands retain their own scan and
        // repeated targets cannot restart a scan of the remaining suffix.
        // Substitutions still contain independent commands to inspect.
        if (target && !target.dynamic) {
          for (let next = nextCommandIndex(target.start); next < commands.length && commands[next].index < target.end; next++) {
            redirectedCommands.add(next);
          }
        }
        // Preserve a credential-shaped target as the sensitive candidate.
        // Ordinary redirections still leave the option's argument pending.
        if (complete && target && (target.dynamic || (kind === 'cookie' ? COOKIE_PAIR.test(target.value) : target.value.includes(':')))) {
          return target;
        }
      }
      return undefined;
    };
    let dynamicOption = false;
    for (;;) {
      const fresh = lookahead === undefined;
      const word = takeWord();
      if (!word) break;
      // Reaching the same word with the same option state repeats the rest
      // of an earlier scan. Independent commands still get their own scan.
      if (fresh) {
        const key = `${word.start}:${word.end}:${scan.restartAt}:${dynamicOption}:${scan.backtickWrapped}`;
        if (scannedWords.has(key)) break;
        scannedWords.add(key);
      }
      if (word.value === '--') {
        // An expansion can emit an option that consumes this word as its
        // argument. A later literal terminator still ends this command.
        if (!dynamicOption) break;
        dynamicOption = false;
        continue;
      }
      dynamicOption = word.expansion;
      const option = curlValueOption(word.value);
      if (!option) continue;
      const { kind, offset } = option;
      const attached = offset < word.value.length || (word.value.startsWith('--') && word.value.includes('='));
      // A separate login flag remains sensitive even when another option
      // could consume it as data. Recheck it instead of exempting its login.
      const argument = attached ? word : takeWord(kind);
      if (!attached && curlValueOption(argument?.value ?? '')?.kind === 'login') { lookahead = argument; continue; }
      // An expanding value can emit further options. Quoted scalar values
      // consume just this argument, so a later terminator stays literal.
      dynamicOption = argument?.splitExpansion ?? false;
      if (!argument || kind === 'other') continue;
      const value = attached ? word.value.slice(offset) : argument.value;
      if (!argument.dynamic && (kind === 'cookie' ? !COOKIE_PAIR.test(value) : !value.includes(':'))) continue;
      maskArgument(word, argument, offset, attached);
      curlCoveredThrough = Math.max(curlCoveredThrough, argument.end);
      if (scan.restartAt !== undefined && argument.end > scan.restartAt) scan.restartAt = nextCommandAt(argument.end);
    }
  }
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) {
      if (range.end > last.end) { last.end = range.end; last.suffix = range.suffix; }
    }
    else merged.push({ ...range });
  }
  let through = 0;
  const parts = [];
  for (const { start, end, suffix = '' } of merged) {
    const marker = `[REDACTED:secret-key:${secretMarker(text.slice(start, end))}]`;
    generatedMarkers?.add(marker);
    parts.push(text.slice(through, start), marker, suffix);
    through = end;
  }
  return parts.join('') + text.slice(through);
}
