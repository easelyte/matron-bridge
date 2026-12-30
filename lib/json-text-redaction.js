const JSON_TOKEN = /"(?:\\[\s\S]|[^"\\])*"|[{}[\]:,]|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g;

// Decode verified JSON strings before checking their contents. Replacing only
// source tokens preserves whitespace, duplicate keys and exact number literals.
// An explicit stack and a total parsing budget bound deeply encoded input.
export function redactJsonText(text, { redactText, redactProperty, redactKey = value => value }, budget = { remaining: text.length * 8 }) {
  const frames = [];
  const makeFrame = (source, done) => {
    budget.remaining -= source.length;
    if (budget.remaining < 0) throw new Error('Nested JSON exceeds the secret-checking work limit');
    if (!/^\s*[[{"]/.test(source)) return null;
    try { JSON.parse(source); } catch { return null; }
    const tokens = Array.from(source.matchAll(JSON_TOKEN), match => ({
      raw: match[0], start: match.index, end: match.index + match[0].length,
    }));
    const stack = [];
    const ends = new Map();
    for (let index = 0; index < tokens.length; index++) {
      const raw = tokens[index].raw;
      if (raw === '{' || raw === '[') stack.push(index);
      else if (raw === '}' || raw === ']') ends.set(stack.pop(), index);
    }
    return { source, tokens, ends, index: 0, through: 0, parts: [], done };
  };
  let output;
  const root = makeFrame(text, value => { output = value; });
  if (!root) return null;
  frames.push(root);
  while (frames.length) {
    const frame = frames.at(-1);
    const { source, tokens } = frame;
    if (frame.index === tokens.length) {
      frames.pop();
      frame.done(frame.parts.join('') + source.slice(frame.through));
      continue;
    }
    const token = tokens[frame.index++];
    const replace = (end, value) => {
      frame.parts.push(source.slice(frame.through, token.start), value);
      frame.through = end;
    };
    if (!token.raw.startsWith('"')) continue;
    const decoded = JSON.parse(token.raw);
    if (tokens[frame.index]?.raw === ':') {
      const checkedKey = redactKey(decoded);
      if (checkedKey !== decoded) replace(token.end, JSON.stringify(checkedKey));
      const valueIndex = frame.index + 1;
      const valueEnd = frame.ends.get(valueIndex) ?? valueIndex;
      const valueToken = tokens[valueIndex];
      const end = tokens[valueEnd].end;
      const replacement = redactProperty(decoded, valueToken.raw, () => source.slice(valueToken.start, end));
      if (replacement !== null) {
        frame.parts.push(source.slice(frame.through, valueToken.start), replacement);
        frame.through = end;
        frame.index = valueEnd + 1;
      }
      continue;
    }
    const done = checked => {
      if (checked !== decoded) replace(token.end, JSON.stringify(checked));
    };
    const child = makeFrame(decoded, done);
    if (child) frames.push(child);
    else done(redactText(decoded));
  }
  return output;
}

// A log line or a curl command can contain a complete JSON document. Record
// balanced candidates once; an invalid outer fragment must not hide an inner
// object, and a parsing budget bounds repeated attempts on malformed nesting.
export function redactJsonFragments(text, callbacks, redactOutside, budget = { remaining: text.length * 8 }) {
  const nextStart = /[[{"]/g;
  const escapedQuote = index => {
    let start = index;
    while (start > 0 && text[start - 1] === '\\') start--;
    return (index - start) % 2 === 1;
  };
  const endOfCandidate = start => {
    const stack = [];
    let quote = text[start] === '"';
    for (let index = start + (quote ? 1 : 0); index < text.length; index++) {
      if (--budget.remaining < 0) throw new Error('Nested JSON exceeds the secret-checking work limit');
      const ch = text[index];
      if (quote) {
        if (ch === '\\') { index++; continue; }
        if (ch === '\r' || ch === '\n') return null;
        if (ch !== '"') continue;
        quote = false;
        if (!stack.length) return index + 1;
      } else if (ch === '\\') index++;
      else if (ch === '"') quote = true;
      else if (ch === '{' || ch === '[') stack.push(ch);
      else if (ch === '}' || ch === ']') {
        if (stack.pop() !== (ch === '}' ? '{' : '[')) return null;
        if (!stack.length) return index + 1;
      }
    }
    return null;
  };
  let through = 0;
  let pendingThrough = 0;
  let pendingParts = [];
  const parts = [];
  for (let match = nextStart.exec(text); match; match = nextStart.exec(text)) {
    const start = match.index;
    // A log can contain escaped JSON without its outer string delimiter.
    // Its escaped quotes cannot start JSON string candidates. Reconsidering
    // each one would repeatedly scan the remaining log and exhaust the budget.
    // Leave these bytes to the existing plain-text secret checks.
    if (text[start] === '"' && escapedQuote(start)) continue;
    const end = endOfCandidate(start);
    if (end === null) continue;
    const source = text.slice(start, end);
    if (text[start] === '"') {
      // An arbitrary prose quote cannot hide an object beginning inside it.
      // Accept a string candidate only when it contains serialized JSON.
      budget.remaining -= source.length;
      if (budget.remaining < 0) throw new Error('Nested JSON exceeds the secret-checking work limit');
      let decoded;
      try { decoded = JSON.parse(source); } catch { continue; }
      if (!/^\s*[[{"]/.test(decoded)) continue;
      try { JSON.parse(decoded); } catch { continue; }
    }
    const safe = redactJsonText(source, callbacks, budget);
    if (safe === null) continue;
    // Keep enclosing assignment/flag context without running a plain-text
    // matcher back through verified JSON. If that context masks the probe,
    // it must also mask the whole fragment used as its value. The probe is
    // never substituted into input or searched for in user text.
    const probe = 'StructuredValueFixture99';
    // A masked probe means the fragment belongs to an enclosing credential.
    // Keep that prefix's context for the next scan so any suffix retains its
    // secret-key context. Charge repeated prefixes to the shared work limit.
    budget.remaining -= start - through;
    if (budget.remaining < 0) throw new Error('Nested JSON exceeds the secret-checking work limit');
    const prefix = redactOutside(pendingParts.join('') + text.slice(pendingThrough, start) + probe);
    nextStart.lastIndex = end;
    if (!prefix.endsWith(probe)) {
      // Retain the structured checks even when the enclosing assignment owns
      // this fragment. Its plain-text matcher may end before an inner field.
      pendingParts.push(text.slice(pendingThrough, start), safe);
      pendingThrough = end;
      continue;
    }
    parts.push(prefix.slice(0, -probe.length), safe);
    through = end;
    pendingThrough = end;
    pendingParts = [];
  }
  return parts.join('') + redactOutside(pendingParts.join('') + text.slice(pendingThrough));
}
