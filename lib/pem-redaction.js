// Match each delimiter once. Repeated unmatched BEGIN markers must not search
// the same remaining document for an END on every attempt.
export function redactPrivateKeys(text, secretMarker) {
  const starts = new Map();
  const ranges = [];
  for (const match of text.matchAll(/-----(BEGIN|END) ([A-Z0-9 -]{0,80}PRIVATE KEY)-----/g)) {
    const [, kind, label] = match;
    if (kind === 'BEGIN') {
      if (!starts.has(label)) starts.set(label, match.index);
      continue;
    }
    const start = starts.get(label);
    if (start === undefined) continue;
    const end = match.index + match[0].length;
    starts.delete(label);
    const range = { start, end };
    while (ranges.length && ranges.at(-1).end >= range.start) {
      range.start = Math.min(range.start, ranges.pop().start);
    }
    ranges.push(range);
  }
  let through = 0;
  const output = [];
  for (const { start, end } of ranges) {
    output.push(text.slice(through, start), `[REDACTED:private-key-pem:${secretMarker(text.slice(start, end))}]`);
    through = end;
  }
  return output.join('') + text.slice(through);
}
