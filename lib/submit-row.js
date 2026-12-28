// The row below the options of a question that takes several answers. It has
// no number. It reads "Submit", or "Next" when another question follows, and
// the Down key stops on it.
import { compactScreenText, SCREEN_CLEARED_RE } from './prompt-detector.js';
import { withoutBox } from './several-answers.js';

// Claude starts the row's word in column 8, three columns after the cursor
// glyph's. An option's label starts further right, so one that reads "Submit"
// or "Next" does not count.
// eslint-disable-next-line no-control-regex
const SUBMIT_AT_CURSOR_RE = /^❯(?:\x1b\[[0-9;]*m)*(?:\x1b\[8G|\x1b\[4C| {4})(?:\x1b\[[0-9;]*m)*(?:Submit|Next)(?=[\r\n\x1b]|$)/;

const fromLastCursor = (raw) => raw.slice(Math.max(raw.lastIndexOf('❯'), 0));
export const clearedSinceCursor = (raw) => SCREEN_CLEARED_RE.test(fromLastCursor(raw));

// Whether the menu cursor Claude drew last is on that row, and still there.
// `raw` is terminal output.
export function cursorOnSubmitRow(raw) {
  return SUBMIT_AT_CURSOR_RE.test(fromLastCursor(raw)) && !clearedSinceCursor(raw);
}

// How many rows up from the cursor the last option above the free-text row is:
// two from the Submit row, one from the free-text row, none from an option.
// `shownCursor` is the compact text from the cursor on, as the detector read it.
export function rowsUpToOptions(shownCursor, options) {
  if (/^❯(?:submit|next)/.test(shownCursor || '')) return 2;
  return shownCursor?.startsWith(`❯${options.at(-1).key}.`) ? 1 : 0;
}

const rowAtCursor = (rows) => rows.filter((row) => row.includes('❯')).at(-1);

// Whether the cursor Claude drew last is on this option. Claude draws the label
// again there, but not its number or its box. `rows` are compact screen text.
export function cursorOnOption(rows, option) {
  return rowAtCursor(rows) === `❯${compactScreenText(withoutBox(option.label))}`;
}

// The same for the free-text row. Once it holds an answer of the user's, Claude
// draws the cursor alone.
export const cursorOnTextRow = (rows, options) => rowAtCursor(rows) === '❯' || cursorOnOption(rows, options.at(-1));

// The parts of the menu's key hints. Claude redraws only the characters that
// changed, so a part may arrive with some of them missing.
const HINTS = ['↑/↓tonavigate', '←/→toswitch', '←togoback', 'spacetotoggle', 'entertoconfirm', 'entertoselect', 'esctocancel'];

function isPartOf(text, whole) {
  let at = 0;
  for (const c of text) {
    at = whole.indexOf(c, at) + 1;
    if (!at) return false;
  }
  return true;
}

// "ctrl+g to edit in <editor>" names whichever editor is set.
const isEditorHint = (text) => text.includes('rl+g') && isPartOf(text.replace(/in.*$/, ''), 'ctrl+gtoedit');
const isHint = (text) => isEditorHint(text) || HINTS.some((hint) => isPartOf(text, hint));
const isHintRow = (row) => row.split('·').every(isHint);

// Whether every drawn row is one of the menu's own: an option, the row below
// them, or the key hints. `rows` are compact screen text.
// A box that is not the option's own is none: something was ticked since.
export function onlyMenuRows(rows, options) {
  const labels = options.map((o) => compactScreenText(o.label));
  const words = [...labels, ...labels.map((l) => l.replace(/^\[.?\]/, ''))]
    .filter(Boolean).sort((a, b) => b.length - a.length);
  const withoutLabels = (row) => words.reduce((rest, word) => rest.replaceAll(word, ''), row);
  const withoutMarks = (row) => row.replace(/❯|\d+\.|submit|next/g, '');
  // In either order: a label such as "R" takes letters out of the hints, and
  // "MIT" out of "submit".
  const hasNewBox = (row) => /\[.?\]/.test(withoutLabels(row));
  return rows.every((row) => !hasNewBox(row) && [row, withoutMarks(withoutLabels(row)), withoutLabels(withoutMarks(row))].some(isHintRow));
}

// Whether every drawn row belongs to this question: as above, or the question
// itself, an option's description, or the border. So it is still open.
export function onlyQuestionRows(rows, { question, options }) {
  const own = [question, ...options.map((o) => o.description || '')].map(compactScreenText);
  return onlyMenuRows(rows.filter((row) => !/^─+$/.test(row) && !own.some((text) => text.includes(row))), options);
}
