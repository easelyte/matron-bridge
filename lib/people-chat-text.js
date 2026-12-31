// Words of another person, for the agent of a people chat and for its cards.
import { oneLine, quotedField } from './peer-text.js';

const TITLE_MAX = 120;

// Text of another person with nothing in it that can't be seen: emoji and the
// scripts whose spelling uses joiners keep theirs.
const JOINED = String.raw`[[\p{L}\p{M}]&&[\p{scx=Arab}\p{scx=Syrc}\p{scx=Mong}\p{scx=Deva}\p{scx=Beng}\p{scx=Guru}\p{scx=Gujr}\p{scx=Orya}\p{scx=Taml}\p{scx=Telu}\p{scx=Knda}\p{scx=Mlym}\p{scx=Sinh}]]`;
const PICTURE = String.raw`\p{Extended_Pictographic}`;
const HIDDEN = new RegExp(`[[\\p{Cc}\\p{Cf}\\p{Cs}\\p{DI}]--[\\n\\t]](?<!${PICTURE}\\ufe0f|[0-9#*]\\ufe0f(?=\\u20e3)|${PICTURE}[\\ufe0f\\p{EMod}]?\\u200d(?=${PICTURE})|${JOINED}[\\u200c\\u200d](?=${JOINED}))`, 'gv');
export const visibleText = value => String(value ?? '').replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n').replace(HIDDEN, '');

// A name or title someone else may have chosen, on one line.
export function shownTitle(value) {
  const chars = [...oneLine(visibleText(value)).trim()];
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join('')}…` : chars.join('');
}
export const quotedTitle = value => `"${quotedField(shownTitle(value))}"`;

// Somebody's words as a quote, every line of it.
export const quoteLines = text => visibleText(text).split('\n').map(line => `> ${line}`).join('\n');

// Claude puts the file behind an `@` into the words of a turn by itself, with
// no step the guard is asked about. With this sign it doesn't. An address, or a
// name within a path, keeps its own.
export const withoutMentions = text => text.replace(/(?<![\p{L}\p{N}._/-])@/gu, '\uff20');
