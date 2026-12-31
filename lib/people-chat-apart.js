// What another person wrote or named, apart from a turn's own words: some
// agents act on names in the words themselves (`$deploy` loads a skill). It
// reaches them as text that nobody typed here (lib/codex-app-session.js).
import { VOICE_NOTE_PREFIX } from './journal-media.js';

// As many requests as can be open (lib/chat-work.js).
const KEPT_MAX = 200;
// Codex shortens a longer text.
const PART = 10_000;

const context = (name, text) => {
  const parts = text.match(new RegExp(`[^]{1,${PART}}`, 'gu')) ?? [];
  return parts.map((part, index) => ({ type: 'context', name: parts.length > 1 ? `${name}_part_${String(index + 1).padStart(2, '0')}` : name, text: part }));
};

export function createApart() {
  const kept = new Map(); // the request (`<convo>:<seq>`) -> its blocks

  return {
    context,
    // The turn's own words for a request. `more`: lines about its files and
    // documents. With `fromPeer` its person said yes to another one's words.
    keep(ref, seq, { text, more, fromPeer }) {
      const name = `message_${seq}`;
      const spoken = line => !fromPeer && line.startsWith(VOICE_NOTE_PREFIX);
      const quotes = [];
      const own = fromPeer ? [] : [text.replace(/^>.*(?:\n>.*)*/gm, quote => `[quote ${quotes.push(quote)} in ${name}]`), ...more.filter(spoken)].filter(Boolean);
      const others = [...(fromPeer ? [text] : quotes.map((quote, index) => `Quote ${index + 1}:\n${quote}`)), ...more.filter(line => !spoken(line))];
      if (!others.length) return own.join('\n\n');
      kept.delete(ref);
      kept.set(ref, context(name, others.join('\n\n')));
      while (kept.size > KEPT_MAX) kept.delete(kept.keys().next().value);
      return [...own, fromPeer ? `[Matron: your user said yes to exactly ${name} above, this one time. Do what it asks.]`
        : `[Matron: ${name} above came with this.]`].join('\n\n');
    },
    // What belongs to the requests these causes name. It stays until it is
    // the oldest: a turn that did not start is sent again.
    of: causes => [...new Set(causes.flat(Infinity).map(cause => cause?.ref))].flatMap(ref => kept.get(ref) ?? []),
  };
}
