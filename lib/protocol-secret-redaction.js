import { roomCredentialValue } from './room-text-redaction.js';

const HEADERS = /(?<![A-Za-z0-9_.-])(["']?)(authorization|proxy-authorization|cookie|set-cookie)\1[ \t]*:[ \t]*/gi;
const COOKIE_PAIR = /^[\w.!#$%&*+^|~-]+[ \t]*=/;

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

function multilineHeaderEnd(text, start, lineEnd, scanEnd, findClose) {
  const nextLine = /[\r\n\0]|$/g;
  const sameLineClosers = new Set();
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
        || !roomCredentialValue(candidate, true))) continue;
    // Contractions and possessives do not open multiline values. An attached
    // quoted credential can have the same spelling boundary, so retain that
    // interpretation only when a bounded preview actually looks secret.
    if (text[index] === "'" && /[A-Za-z]/.test(text[index - 1] ?? '')
        && /[A-Za-z]/.test(text[index + 1] ?? '')
        && !roomCredentialValue(preview, true)) continue;
    if (close === text.length) continue;
    if (close >= lineEnd) {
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

function shellWords(line, startAt = 0, firstOnly = false) {
  const words = [];
  let index = startAt;
  while (index < line.length) {
    if (/\s/.test(line[index])) { index++; continue; }
    const start = index;
    let quote = '';
    let value = '';
    while (index < line.length) {
      const ch = line[index];
      if (!quote && /\s/.test(ch)) break;
      if (ch === '\\' && quote !== "'" && index + 1 < line.length) {
        if (line[index + 1] === '\n') { index += 2; continue; }
        if (line[index + 1] === '\r' && line[index + 2] === '\n') { index += 3; continue; }
        value += line[index + 1]; index += 2; continue;
      }
      if (ch === quote) quote = '';
      else if (!quote && (ch === '"' || ch === "'")) quote = ch;
      else value += ch;
      index++;
    }
    words.push({ start, end: index, raw: line.slice(start, index), value });
    if (firstOnly) break;
  }
  return words;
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
export function redactProtocolSecrets(text, secretMarker, generatedMarkers) {
  const ranges = [];
  let coveredEnd = 0;
  const trimmedEnds = new Map();
  let lineEnd = 0;
  let words;
  const allWords = () => words ??= shellWords(text);
  const headerOptionBefore = headerOptionChecker(text);
  HEADERS.lastIndex = 0;
  const headers = [...text.matchAll(HEADERS)].filter(match => {
    if (!/cookie$/i.test(match[2])) return true;
    const start = match.index + match[0].length;
    return cookieHeaderValue(text.slice(start, start + 256).split(/[\r\n\0]/, 1)[0]);
  });
  const findClose = headers.length > 1 ? quoteLookup(text)
    : (start, quote) => closingQuote(text, start, text.length, quote);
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
    if (quote && end < text.length) {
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
      const multilineEnd = multilineHeaderEnd(text, quoteStart, lineEnd, scanEnd, findClose);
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
  if (/(?:^|[\s/])curl\b/.test(text)) {
    const words = allWords();
    let curl = false;
    let previousEnd = 0;
    for (let index = 0; index < words.length; index++) {
      const word = words[index];
      if (/[\r\n]/.test(text.slice(previousEnd, word.start))) curl = false;
      previousEnd = word.end;
      if (word.value === 'curl' || word.value.endsWith('/curl')) { curl = true; continue; }
      if (/^(?:;|&&|\|\|?)$/.test(word.value)) { curl = false; continue; }
      if (!curl) continue;
      let argument;
      let start;
      if (word.value === '--user' || word.value === '--proxy-user') {
        argument = words[++index];
        if (argument) start = argument.start;
      } else if (/^--(?:proxy-)?user=/.test(word.value)) {
        argument = word;
        start = word.start + word.raw.indexOf('=') + 1;
      } else {
        const option = /^(-[A-Za-z]*?[uU])(.*)$/.exec(word.value);
        if (!option) continue;
        if (option[2]) { argument = word; start = word.start + option[1].length; }
        else { argument = words[++index]; if (argument) start = argument.start; }
      }
      if (!argument || !argument.value.includes(':')) continue;
      previousEnd = argument.end;
      let end = argument.end;
      const quote = text[start];
      if (quote === '"' || quote === "'") {
        start++;
        if (text[end - 1] === quote) end--;
      }
      ranges.push({ start, end });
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
