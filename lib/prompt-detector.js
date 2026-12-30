import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { stripPromptBidi } from './prompt-buttons.js';
import { looksLikePermissionDialog } from './permission-hook-cover.js';

// Strip ANSI escape sequences, converting cursor-positioning escapes to
// equivalent whitespace via a single left-to-right column-aware tokenising
// pass. The pass tracks the current visible column (1-indexed) so it can
// convert Cursor Horizontal Absolute (CHA, `\x1b[<n>G`) into the correct
// number of padding spaces — something a stateless regex chain cannot do.
//
// Tokeniser priority (matches in order):
//   1. OSC sequence  \x1b]…\x07      (drop)
//   2. CSI sequence  \x1b[…          (interpret or drop per type)
//   3. Other escape  \x1b + one byte  (drop)
//   4. CR  \r                         (reset col to 1, emit nothing)
//   5. LF  \n                         (emit \n, reset col to 1)
//   6. Literal-text run /[^\x1b\r\n]+/ (emit, advance col)
//
// The literal-text token MUST stop on \x1b, \r, AND \n so that CR/LF are
// always seen as their own tokens and never silently swallowed (plan-review
// R1 B3 — a \x1b-only stop set breaks CR/A1 repositioning).
//
// CSI sequences handled:
//   CHA  \x1b[<n>G  — move to absolute column n:
//     target = clamp(n, 1, COL_CAP)
//     target > col  → append (target-col) spaces, col = target
//     target <= col → col = target (no rewrite — accepted limitation A1)
//   Cursor-forward  \x1b[<n>C  → append min(n, MAX_FWD_SPACES) spaces
//   Cursor-down / next-line  \x1b[<n>[BE]  → append min(n, ROW_CAP) newlines, col = 1
//   CUP  \x1b[<row>;<col>H (or f)  — Claude places every row of a full repaint
//     (after a terminal resize) this way, so dropping it glued the rows of a
//     menu together:
//       same row as the last CUP (counting LF / cursor-down / cursor-up since)
//         → like CHA to <col>
//       a row below it → that many newlines (capped at ROW_CAP), then <col>
//       a row above it, or no CUP seen yet → one newline unless the current
//         line is empty, then <col> (no rewrite of rows already emitted)
//   All other CSI / OSC / escape  → drop, col unchanged
//
// Constants (MUST stay distinct — CHA and cursor-forward have different semantics):
//   COL_CAP = 120        CHA clamps to real terminal width (PTY spawned at cols=120)
//   MAX_FWD_SPACES = 80  cursor-forward per-escape byte-budget cap (unchanged from old code)
//   ROW_CAP = 50         cursor-down newline cap (unchanged from old code)

const COL_CAP = 120;
const MAX_FWD_SPACES = 80;
const ROW_CAP = 50;

// Master tokeniser — matches one token at a time from position `pos`.
// Returns { type, raw, n? } or null when the input is exhausted.
//   type 'osc'     — OSC sequence (drop)
//   type 'csi'     — parsed CSI with final byte and .n (first numeric arg, 0 if absent)
//   type 'esc'     — bare escape (drop)
//   type 'cr'      — carriage return
//   type 'lf'      — line feed
//   type 'text'    — literal-text run
// eslint-disable-next-line no-control-regex
const TOKEN_RE = /\x1b\][^\x07]*\x07|\x1b\[([0-9;?<>=!]*)([ -/]*)([@-~])|\x1b[@-_a-z]|\r|\n|[^\x1b\r\n]+/g;

export function stripAnsi(s) {
  let col = 1;
  let row = null; // screen row, once a cursor-position escape has named one
  const out = [];

  for (const m of s.matchAll(TOKEN_RE)) {
    const raw = m[0];

    if (raw[0] !== '\x1b' && raw !== '\r' && raw !== '\n') {
      // Literal-text run
      out.push(raw);
      col += raw.length;
      continue;
    }

    if (raw === '\r') {
      // CR: reposition col, emit nothing (accepted limitation A1)
      col = 1;
      continue;
    }

    if (raw === '\n') {
      out.push('\n');
      col = 1;
      if (row !== null) row++;
      continue;
    }

    // Escape sequence — raw[0] === '\x1b'
    if (raw[1] === ']') {
      // OSC: drop
      continue;
    }

    if (raw[1] === '[') {
      // CSI: raw[1]='[', m[1]=params, m[2]=intermediates, m[3]=final byte
      const params = m[1] ?? '';
      const final = m[3];
      const firstParam = params.split(';')[0];
      const n = firstParam === '' ? 1 : (parseInt(firstParam, 10) || 1);

      if (final === 'G') {
        // CHA — Cursor Horizontal Absolute
        const target = Math.max(1, Math.min(n, COL_CAP));
        if (target > col) {
          out.push(' '.repeat(target - col));
        }
        col = target;
        continue;
      }

      if (final === 'C') {
        // Cursor Forward
        const spaces = Math.min(n, MAX_FWD_SPACES);
        out.push(' '.repeat(spaces));
        col += spaces;
        continue;
      }

      if (final === 'B' || final === 'E') {
        // Cursor Down / Next-Line
        const newlines = Math.min(n, ROW_CAP);
        out.push('\n'.repeat(newlines));
        col = 1;
        if (row !== null) row += n;
        continue;
      }

      if (final === 'A') {
        if (row !== null) row = Math.max(1, row - n);
        continue;
      }

      if (final === 'H' || final === 'f') {
        // CUP: Cursor Position. A full repaint places each row this way.
        const target = Math.max(1, Math.min(parseInt(params.split(';')[1], 10) || 1, COL_CAP));
        if (row !== null && n === row) {
          if (target > col) out.push(' '.repeat(target - col));
        } else {
          // To a row below: that many rows down. To a row above, or from an
          // unknown row: a new line, unless nothing is on this one yet.
          const lineEmpty = !out.length || out[out.length - 1].endsWith('\n');
          const down = row !== null && n > row ? Math.min(n - row, ROW_CAP) : (lineEmpty ? 0 : 1);
          out.push('\n'.repeat(down) + ' '.repeat(target - 1));
        }
        row = n;
        col = target;
        continue;
      }

      // All other CSI (color, screen-clear, cursor up/back, mouse modes): drop
      continue;
    }

    // All other escapes (\x1b + one byte): drop
  }

  return out.join('');
}

// Claude's TUI renders its input field with a full-line background fill:
// each (possibly wrapped) line looks like `\x1b[48;5;<n>m\x1b[38;5;<n>m❯ <text>`.
// Nothing else in the stream opens a line with a background-colour SGR —
// response prose and the status bar use foreground colours + cursor moves
// only. These lines MUST be removed before stripAnsi, otherwise the user's
// own wrapped message becomes a phantom `❯`-cursor menu and the arrow-menu
// detector surfaces it as "Claude is asking". Matched theme-independently
// via the SGR structure (any 256/truecolour background), not specific colours.
// eslint-disable-next-line no-control-regex
const INPUT_BOX_OPEN_RE = /^[\r\s]*\x1b\[48[;0-9:]*m/;

// Footer that closes Claude Code's queued-message ("type-ahead") widget. Hoisted
// above stripInputBox so the box stripper can spare it (see below); stripQueuedWidget
// reuses it. Matched whitespace-tolerantly since stripAnsi can vary inter-word spacing.
const QUEUED_FOOTER_RE = /press\s+up\s+to\s+edit\s+queued\s+messages/i;

export function stripInputBox(raw) {
  if (!raw || raw.indexOf('\x1b[48') === -1) return raw;
  return raw.split('\n').filter(line => {
    if (!INPUT_BOX_OPEN_RE.test(line)) return true;
    // Keep genuine highlighted menu options (a number/letter follows the
    // marker, e.g. `❯ 1. Yes`) so we never strip a real selection; only
    // the free-text input field (`❯ <prose>`) gets dropped.
    const vis = stripAnsi(line).trim();
    if (/^[❯>▶►]?\s*\d+[.)]/.test(vis)) return true;
    if (/^[❯>▶►]?\s*\(?[a-zA-Z]\)?[.)]\s/.test(vis)) return true;
    // Keep the queued-widget footer even when it renders as its own
    // background-filled row, so stripQueuedWidget (which runs later, after
    // stripAnsi) can still anchor on it and blank the queued type-ahead lines.
    // Without this, a footer dropped here leaves a numbered queued line
    // (`❯ 1. …`, kept by the numbered exception above) to trip a phantom menu.
    if (QUEUED_FOOTER_RE.test(vis)) return true;
    return false;
  }).join('\n');
}

const YN_RE = /[[(]\s*[yY]\s*\/\s*[Nn]\s*[\])]|[[(]\s*[Yy]\s*\/\s*[nN]\s*[\])]/;
// The TUI uses cursor-positioning escapes between menu marker, number, and
// label rather than literal spaces — after ANSI strip the line looks like
// `❯1.Yes,andbypasspermissions`. Allow zero spaces after every separator.
// Also accept an optional menu marker (❯ etc.) before the number/letter so
// the "current selection" line still parses as a numbered/lettered item.
const NUMBERED_LINE_RE = /^[\s❯>▶►]*(\d+)[.)]\s*(.+)$/;
const LETTERED_LINE_RE = /^[\s❯>▶►]*\(?([a-zA-Z])\)?[.)]\s*(.+)$/;
const ARROW_MARKER_RE = /^(\s*)([❯>▶►])\s*(.+)$/;
// Marker set for DETECTING an arrow menu — deliberately excludes ASCII `>`:
// claude's TUI renders past USER messages in the transcript as `> hi`, so a
// resume's full-screen repaint is full of `>`-prefixed lines that are chat
// history, not menus. Real selection menus always use ❯/▶/►. ASCII `>` stays
// in ARROW_MARKER_RE (stripping/question-cleanup) and the numbered/lettered
// prefix classes, where a number/letter must also match.
const ARROW_MENU_MARKER_RE = /^(\s*)([❯▶►])\s*(.+)$/;

// Lines that look like UI chrome rather than real menu options. The TUI
// renders separators (box drawing), status bars (⏵⏵, ◉), and so on around
// the input area; misreading these as menu items produces false positives
// the moment claude paints its welcome screen.
const SEPARATOR_RE = /^[-=_─-╿▀-▟‐-―]+$/;
// CHROME_RE rejects lines that contain TUI decoration we treat as a hard
// "this isn't a menu item" signal. Beyond the existing button/marker
// glyphs, include the tree-drawing brackets used in claude's tool-call
// status output (`⎿ Read foo.md`, `⎿ Referenced file ...`) and the
// sparkle/spinner glyphs in status lines (`✻ Baked for 2m33s`). Without
// these, the arrow-menu detector happily reads a `❯ /compact` slash-
// command suggestion plus its trailing `⎿ ...` status lines as a real
// menu and asks the user to pick an option.
const CHROME_RE = /[⏴-⏺◀-◿⬅-⬍⎰-⎿✢-✿]|⏵⏴|◉|◯|·\s+\//;

// A box border with a status badge drawn into it — newer Claude Code paints
// the effort level into the input box's top edge ("▔▔▔▔ ● high · /effort ▔").
// It bounds a screen region just like a bare separator, but the badge text
// stops SEPARATOR_RE from matching, so the question walk above a menu absorbed
// it and the menu was then rejected for the `· /` chrome in its question. Only
// a run of border glyphs carrying chrome counts: a plain labelled rule
// ("──── Pick one ────") is still read as question text.
const BADGE_BORDER_RE = /^[─-╿▀-▟]{3,}\s.*\s[─-╿▀-▟]+$/;

function isSeparatorLine(text) {
  return SEPARATOR_RE.test(text) || (BADGE_BORDER_RE.test(text) && CHROME_RE.test(text));
}

function looksLikeRealMenuItem(text) {
  if (!text) return false;
  if (SEPARATOR_RE.test(text)) return false;
  if (CHROME_RE.test(text)) return false;
  // Reject lines that are mostly non-alphanumeric (status bars, art).
  const alnum = (text.match(/[\p{L}\p{N}]/gu) || []).length;
  if (alnum < 2 || alnum / text.length < 0.3) return false;
  return true;
}

// Real menu options are concise — the longest claude ships (`/login`
// options) is ~68 chars. A label far longer than that is wrapped prose,
// not a menu item: the classic signature of a wrapped line of response
// text or the input field bleeding into the detector. Reject options
// above this bound (terminal width is 120, so a wrapped line lands ~110+).
const MENU_OPTION_MAX_LEN = 90;

function looksLikeMenuOption(text) {
  return looksLikeRealMenuItem(text) && text.length <= MENU_OPTION_MAX_LEN;
}

// Keyboard-shortcut hints that the TUI shows alongside a menu (e.g. "shift+tab
// to approve with this feedback", "ctrl-g to edit in VS Code"). These look
// like real menu items by length/alnum but shouldn't be presented to the
// user as choices.
const KEYBOARD_HINT_RE = /\b(shift\+?tab|ctrl[+-]?[a-z]|alt[+-]?[a-z]|esc(?:ape)?|enter|return)\b\s+to\s+\w/i;

function isKeyboardHintLine(text) {
  return KEYBOARD_HINT_RE.test(text);
}

// Claude Code folds a large pasted message in the input box into a placeholder
// widget that renders as `❯ [Pasted text #1 +9 lines]` with a `paste again to
// expand` hint beneath it. The arrow-marker (❯) matches, so without this guard
// the folded paste is misread as a selection menu — surfacing a phantom prompt
// to the operator and triggering a spurious busy-clear on any multi-line paste.
// Anchored so a real menu option that merely contains the words "paste again
// to expand" isn't mistaken for chrome. The `[Pasted text …]` alternative
// keeps a leading anchor only (the widget can be followed by the dim hint on
// the same line), while the bare hint must be the whole line.
const PASTE_FOLD_RE = /^\[Pasted text\s+#\d+\s+\+\d+\s+lines?\]|^paste again to expand$/i;

function isPasteFoldLine(text) {
  return PASTE_FOLD_RE.test(text);
}

// Claude Code renders messages the user types while a turn is running ("type-
// ahead") in a queued-message widget: one or more `❯ <text>` lines closed by a
// `❯ Press up to edit queued messages` footer. Those `❯ <text>` lines are USER
// INPUT, not menu options — but a queued message that happens to start with a
// number ("❯ 1. also to be clear …") is structurally identical to a numbered
// menu item, so both classifyScreen and the looksLikeUnclassifiedMenu safety
// net misread the widget as a prompt and surface a phantom menu while claude is
// mid-turn. Blank the widget lines (the footer plus the marker lines above it)
// so neither detector sees them. A real menu that happens to sit BELOW the
// widget is untouched. Operates on the ANSI-stripped screen; idempotent (once
// the footer is blanked a second pass matches nothing). QUEUED_FOOTER_RE is
// defined above stripInputBox (which also needs it).
// Spinner repaints can leave a blank spacer or two between the queued messages
// and the footer; tolerate a small run of them, but stop at the first real
// (non-marker, non-blank) line so we never blank unrelated content above.
const QUEUED_WIDGET_MAX_WALK = 24;
const QUEUED_WIDGET_MAX_BLANKS = 2;

export function stripQueuedWidget(screen) {
  if (!screen || !QUEUED_FOOTER_RE.test(screen)) return screen;
  const lines = String(screen).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!QUEUED_FOOTER_RE.test(lines[i])) continue;
    lines[i] = '';
    let blanks = 0;
    for (let j = i - 1; j >= 0 && i - j <= QUEUED_WIDGET_MAX_WALK; j--) {
      const t = (lines[j] || '').trim();
      if (!t) { if (++blanks > QUEUED_WIDGET_MAX_BLANKS) break; continue; }
      if (!/^[❯>▶►]/.test(t)) break; // first real line above the widget — stop
      blanks = 0;
      lines[j] = '';
    }
  }
  return lines.join('\n');
}

// Safety-net heuristic: does the settled screen look like a selection menu the
// classifier COULDN'T parse? Used only when classifyScreen returned null and
// there's no known input cue — to surface an otherwise-invisible prompt rather
// than leave the user blind while the TUI waits. Deliberately tight to
// avoid false positives on normal output: requires a TUI selection cursor
// (❯/▶/►) AND a numbered/lettered option on the same line, with a real label
// (not a paste-fold, keyboard hint, or chrome). The user's own input cursor is
// stripped (stripInputBox) before this runs, so a surviving ❯ is a real menu
// marker; a bare prose numbered list (no cursor) or a single "❯ /command"
// suggestion (no number/letter) is correctly ignored.
export function looksLikeUnclassifiedMenu(screen) {
  if (!screen) return false;
  screen = stripQueuedWidget(screen);
  for (const raw of String(screen).split('\n')) {
    if (!/[❯▶►]/.test(raw)) continue;
    const numbered = raw.match(NUMBERED_LINE_RE);
    const lettered = numbered ? null : raw.match(LETTERED_LINE_RE);
    const label = numbered ? numbered[2] : lettered ? lettered[2] : null;
    if (!label) continue;
    if (isPasteFoldLine(label)) continue;
    if (isKeyboardHintLine(label)) continue;
    if (!looksLikeRealMenuItem(label)) continue;
    return true;
  }
  return false;
}

// Claude's interactive prompts almost always include a final "free-text"
// option ("Tell Claude what to change", "Refine with Ultraplan", "Edit in
// VS Code"). When the user replies to a surfaced prompt with text
// that doesn't parse as a number/letter, we route them to this option and
// pipe their reply into the TUI's text input. The heuristic: the LAST
// option's label starts with one of a handful of well-known verbs.
const FREE_TEXT_LABEL_RE = /^(tell|refine|describe|enter|specify|edit|type|other)\b/i;

function detectFreeTextIdx(options) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const last = options[options.length - 1];
  const label = (last && last.label || '').trim();
  return FREE_TEXT_LABEL_RE.test(label) ? options.length - 1 : null;
}

// How many trailing lines of the stripped screen to consider when looking
// for a prompt. The PTY buffer accumulates many overlapping redraws — when
// claude's TUI repaints a status line every spinner tick the older content
// piles up in the byte stream. Only the bottom of that stream reflects what
// the user can currently see, so restrict classification to roughly one
// screen-worth of trailing lines.
const SCREEN_TAIL_LINES = 50;

// How many lines above the menu we'll walk back to assemble the question.
// claude's modals (e.g. the bypass-permissions warning) include a multi-
// line WARNING + explanation paragraph + URL above the options. The old
// 2-line slice cropped this to just the URL, leaving users staring
// at a question consisting solely of `https://code.claude.com/docs/en/security`.
const QUESTION_LINES_ABOVE_MENU = 12;

// Cursor-forward gaps inside a rendered row come out of stripAnsi as runs of
// spaces ("Anthropic     Console account"); collapse them so the question and
// button labels read as the words claude actually printed.
function squashSpaces(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

// Walk lines[0..startIdx-1] backwards collecting non-blank, non-chrome
// lines until we hit a separator line (e.g. ────) or QUESTION_LINES_ABOVE_MENU
// non-blank lines, whichever comes first. Returns lines in original (top-to-
// bottom) order so the caller can `join(' ')` them into a question string.
function collectQuestionLinesAbove(lines, startIdx) {
  const collected = [];
  let i = startIdx - 1;
  for (; i >= 0 && collected.length < QUESTION_LINES_ABOVE_MENU; i--) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (!trimmed) continue;
    // A row of separator chars (────) marks the top of the modal — anything
    // above it is a different screen region (status bar, prior prompt) so
    // stop walking back. A border carrying a status badge counts too.
    if (isSeparatorLine(trimmed)) break;
    collected.push(trimmed);
  }
  // A separator is only a trustworthy boundary at the start of the capture.
  // Command text can contain the same glyphs. Never approve a cropped tail.
  const complete = !lines.slice(0, i + 1).some(l => l.trim() && !isSeparatorLine(l.trim()));
  return { lines: collected.reverse(), complete };
}

// Claude's own question tool draws one fixed block at the bottom of the
// screen: a border, a header row, the question, options numbered from 1 that
// end with its "Type something" row, and a last row of key hints. Claude's
// earlier output stays on screen above the border, so the generic rule (only
// a border at the very top of the capture proves the question whole) would
// block these questions nearly every time. When every part of the block is in
// the capture, the question is whole whatever was drawn above it. (A prompt
// the detector has already marked incomplete still keeps every later one
// blocked until it is cancelled: see PromptDetector._check.)
//
// The last page of several questions (the answers, then "Submit answers" and
// "Cancel") counts the same way.
//
// A permission dialog never passes: it offers Yes and No, has no "Type
// something" row, and ends with other key hints. Text made to look like this
// block inside a dialog's command does not pass either: the dialog's own
// question, options and key hints are drawn after its command, and nothing
// of that kind may follow the block. Other text may: Claude also updates the
// rows above the block (a tool-call summary, a notice) after drawing it, and
// those arrive later in the output.
const QUESTION_TOOL_HINTS_RE = /^(?=.*\bto navigate\b)(?=.*\b(?:enter to select|space to toggle)\b)(?!.*\bto amend\b).*\besc to cancel$/i;
// Its hints, and that row, while the cursor is on the Submit or Next row. Each
// counts only with the other.
const QUESTION_TOOL_SUBMIT_HINTS_RE = /^(?!.*\bto amend\b).*\bto navigate\b.*\benter to confirm\b.*\besc to cancel$/i;
const QUESTION_TOOL_CURSOR_ON_SUBMIT_RE = /^❯\s+(?:Submit|Next)$/;
// The row under the border: the tabs of several questions
// ("Ask  Colour ✔   Size ✔   Submit"), or one question's header ("Ask · Colour").
const QUESTION_TOOL_TABS_RE = /^Ask(?:\s.*\sSubmit| · \S.*)$/;
const QUESTION_TOOL_BOX_RE = /^\[[ ✔]\]\s+\S/;
const QUESTION_TOOL_FREE_TEXT_RE = /^(?:\[.?\]\s*)?type something\b/i;
// A row that could belong to a dialog drawn after the block.
function looksLikeDialogRow(line) {
  const text = line.trim();
  return isSeparatorLine(text) || /^[╌┄┈-]{4,}/.test(text) || NUMBERED_LINE_RE.test(line) || LETTERED_LINE_RE.test(line)
    || ARROW_MARKER_RE.test(line) || YN_RE.test(text) || isKeyboardHintLine(text) || /\bdo you want to\b/i.test(text);
}

// `optionRows` are the indices in `lines` of the option rows, in order.
function isWholeQuestionTool(lines, optionRows, opts) {
  if (opts.length < 2 || optionRows.length !== opts.length) return false;
  if (looksLikePermissionDialog({ options: opts })) return false;
  if (!opts.every((o, i) => o.key === String(i + 1))) return false;
  // A question ends with the "Type something" row. The last page of several
  // questions lists the answers and offers exactly "Submit answers" and
  // "Cancel" instead. One multiple-choice question submitted with nothing
  // chosen shows that page too.
  const lastPage = opts.length === 2 && opts[0].label === 'Submit answers' && opts[1].label === 'Cancel';
  // Once the user has typed an answer of their own, the "Type something" row
  // shows that answer instead. It counts only in a question that takes several
  // answers: every row has a box, which no dialog draws, and the Submit or Next
  // row and the hint to toggle follow.
  const typedAnswer = !lastPage && !QUESTION_TOOL_FREE_TEXT_RE.test(opts[opts.length - 1].label);
  if (typedAnswer && !opts.every(o => QUESTION_TOOL_BOX_RE.test(o.label))) return false;
  // The key hints close the block; only the tool's Submit or Next row may sit between
  // them and the last option. No part of a dialog follows.
  const lastRow = optionRows[optionRows.length - 1];
  const nextRow = (after) => lines.findIndex((l, i) => i > after && l.trim());
  const submitRow = nextRow(lastRow);
  const onSubmit = submitRow > 0 && QUESTION_TOOL_CURSOR_ON_SUBMIT_RE.test(lines[submitRow].trim());
  let hintsIdx;
  if (onSubmit) {
    // Only a question that takes several answers has the cursor there: every
    // option has a box, no other row has a cursor, and the hints come next.
    if (!opts.every(o => QUESTION_TOOL_BOX_RE.test(o.label))) return false;
    if (lines.slice(optionRows[0], submitRow).some(l => ARROW_MARKER_RE.test(l))) return false;
    hintsIdx = nextRow(submitRow);
    if (hintsIdx < 0 || !QUESTION_TOOL_SUBMIT_HINTS_RE.test(lines[hintsIdx].trim())) return false;
  } else {
    hintsIdx = lines.findIndex((l, i) => i > lastRow && l.trim() && !/^(?:Submit|Next)$/.test(l.trim()));
    if (hintsIdx < 0 || !QUESTION_TOOL_HINTS_RE.test(lines[hintsIdx].trim())) return false;
    if (typedAnswer && !(/\bspace to toggle\b/i.test(lines[hintsIdx])
      && lines.slice(lastRow + 1, hintsIdx).some(l => l.trim()))) return false;
  }
  if (lines.slice(hintsIdx + 1).some(looksLikeDialogRow)) return false;
  // Nothing but descriptions between the options.
  if (lines.slice(optionRows[0], lastRow).some(l => isSeparatorLine(l.trim()))) return false;
  // Above the options: the question, the header, then the border.
  let above = 0;
  for (let i = optionRows[0] - 1; i >= 0 && above <= QUESTION_LINES_ABOVE_MENU; i--) {
    const text = lines[i].trim();
    if (!text) continue;
    if (isSeparatorLine(text)) {
      // The tool's header or row of tabs sits right under the border. Under
      // it: the question, or on the last page only the answers.
      if (above < 2 || !QUESTION_TOOL_TABS_RE.test(lines.slice(i + 1).find(l => l.trim()).trim())) return false;
      return true;
    }
    if (lastPage && looksLikeDialogRow(lines[i])) return false;
    above++;
  }
  return false;
}

// Claude Code's /login method select is a fixed screen: a "Login" heading, one
// sentence about subscriptions and API billing, "Select login method:" and the
// sign-in methods. What sits above it (the slash-command picker that launched
// /login, the input-box border with the effort badge, a resumed conversation)
// belongs to other screen regions, so the generic rule that only a separator
// at the very top of the capture proves the question whole would block this
// select on every paint. Recognise the screen by its own fixed text instead
// and return the panel as the question. Anything that differs (another
// question, an option that is not a known sign-in method) gets null and
// stays under the generic rule.
//
// Claude Code repaints only the cells that changed, so a letter that was
// already on screen at that spot never reaches the byte stream and comes out
// as a space ("E terprise"). The fixed text is matched with up to
// LOGIN_TEXT_MAX_DROPS letters missing, and each option is named by its exact
// method name, so the buttons read cleanly whatever the redraw skipped.
const LOGIN_METHODS = ['Claude account with subscription', 'Anthropic Console account', '3rd-party platform'];
const LOGIN_QUESTION = 'Select login method:';
const LOGIN_TEXT_MAX_DROPS = 2;

function letters(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9:]/g, '');
}

// True when `text` starts with `expected` (or is exactly it, with `whole`),
// allowing a few of expected's letters to be missing.
function matchesDroppingLetters(text, expected, { whole = false } = {}) {
  const a = letters(text), b = letters(expected);
  let i = 0, j = 0, drops = 0;
  while (i < b.length) {
    if (j < a.length && a[j] === b[i]) { i++; j++; continue; }
    if (++drops > LOGIN_TEXT_MAX_DROPS) return false;
    i++;
  }
  return !whole || j === a.length;
}

function loginMethodName(label) {
  return LOGIN_METHODS.find(name => matchesDroppingLetters(label, name)) || null;
}

function loginSelect(questionLines, opts) {
  if (opts.length < 2) return null;
  const names = opts.map(o => loginMethodName(o.label));
  if (names[0] !== LOGIN_METHODS[0]) return null;
  if (!opts.every((o, i) => o.key === String(i + 1) && names[i])) return null;
  const squashed = questionLines.map(squashSpaces);
  if (!squashed.length || !matchesDroppingLetters(squashed[squashed.length - 1], LOGIN_QUESTION, { whole: true })) return null;
  let start = squashed.findLastIndex(l => matchesDroppingLetters(l, 'Login', { whole: true }));
  if (start < 0) start = squashed.findLastIndex(l => /^Claude Code can be used\b/.test(l));
  if (start < 0) start = squashed.length - 1;
  return {
    question: [...squashed.slice(start, -1), LOGIN_QUESTION].join(' '),
    options: opts.map((o, i) => ({ ...o, label: names[i] })),
  };
}

// Whether a prompt read off the screen is that sign-in method picker.
export function isLoginSelectPrompt(prompt) {
  return !!prompt && typeof prompt.question === 'string' && prompt.question.endsWith(LOGIN_QUESTION)
    && prompt.options?.[0]?.label === LOGIN_METHODS[0];
}

// --- Explanatory-prose (preamble) capture ---------------------------------
// In iv-mode claude writes the assistant message (including the prose it wrote
// before an AskUserQuestion) to the transcript only AFTER the tool resolves —
// i.e. after the user answers. But that prose IS on the live PTY screen when
// the menu renders, just separated from it by chrome and pushed up by the
// spinner animation (which the column-aware stripAnsi turns into long runs of
// blank lines). extractPreamble recovers it: collapse blank runs, find the
// assistant-message marker (●) above the menu, and collect the prose between
// it and the question, dropping chrome.

function collapseBlankRuns(lines) {
  const out = [];
  let prevBlank = false;
  for (const l of lines) {
    const blank = !l.trim();
    if (blank && prevBlank) continue;
    out.push(l);
    prevBlank = blank;
  }
  return out;
}

// Prose lines carry real words; spinner-frame fragments ("✢ g", "* n2") do not.
function looksLikeProse(text) {
  if (!text) return false;
  const alnum = (text.match(/[\p{L}\p{N}]/gu) || []).length;
  return alnum >= 8 && alnum / text.length > 0.5;
}

// The AskUserQuestion header renders with a checkbox glyph (☐/☑/▢/▣).
const QUESTION_HEADER_RE = /^\s*[☐☑▢▣]/;

// TodoWrite widget chrome the spinner repaints between the prose and the menu.
// A summary line opens the widget ("7 tasks (2 done, 1 in progress, 4 open)")
// and a collapsed footer closes it ("… +2 completed"). The item rows in between
// carry ◼/◻ glyphs (already CHROME_RE), but a mid-paint redraw can shift the
// glyph off a row, leaving garbled prose ("P opose 2-3 integrat o approaches")
// that slips past looksLikeProse — so once we see the summary we skip the whole
// block through to its footer/blank line.
const TODO_SUMMARY_RE = /^\s*\d+\s+tasks?\s+\(\d+\s+(?:done|in progress|open|completed|pending)\b/i;
const TODO_FOOTER_RE = /^\s*(?:…|\.\.\.)\s*\+\d+\s+\w+/;

// Spinner status line ("✻ Asking clarifying questions… (8m 38s · ↓ 39.6k
// tokens · thought for 26s)"). The leading spinner glyph is usually CHROME_RE,
// but plain '*'/'·' animation frames are not — match the token-count /
// "thought for" telemetry that always rides along instead.
const SPINNER_STATUS_RE = /[↑↓]\s*[\d.]+k?\s+tokens|\bthought for\s+\d+\s*s/i;

// Recover claude's pre-question prose from the recent raw PTY output. `prompt`
// is the detector's classified result (used to locate the question boundary).
// Returns { preamble, complete }; `complete` is true only when the assistant-
// message marker was found AND prose was captured — the caller relies on that
// to decide whether the post-answer transcript copy is a safe duplicate to drop.
export function extractPreamble(raw, prompt) {
  if (!raw || !prompt) return { preamble: '', complete: false };
  const lines = collapseBlankRuns(stripAnsi(stripInputBox(String(raw))).split('\n'));
  const qNorm = (prompt.question || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 30);
  const isOption = (l) => NUMBERED_LINE_RE.test(l) || LETTERED_LINE_RE.test(l);
  const matchesQuestion = (l) => qNorm.length >= 12 && l.toLowerCase().replace(/\s+/g, ' ').includes(qNorm);
  const isWidget = (l) => isOption(l) || QUESTION_HEADER_RE.test(l) || matchesQuestion(l);
  // Bottom-most widget line = the detected menu/question.
  let menuRef = -1;
  for (let i = lines.length - 1; i >= 0; i--) { if (isWidget(lines[i])) { menuRef = i; break; } }
  if (menuRef < 0) return { preamble: '', complete: false };
  // Nearest assistant-message marker (●) above it bounds this turn's prose.
  let start = -1;
  for (let i = menuRef - 1; i >= 0 && menuRef - i < 400; i--) {
    if (/^\s*●/.test(lines[i])) { start = i; break; }
  }
  const from = start >= 0 ? start : Math.max(0, menuRef - 80);

  // Queued/echoed USER input renders with the input cursor (❯) in the region
  // BETWEEN the prose and the menu, and a plain scrollback twin can sit there
  // too — so scan the prose window itself, not below the menu. Collect each
  // cursor line's text so we can drop its plain twin (a queued "should we split
  // the client out of vite btw?" leaked into the preamble otherwise). The
  // cursor line itself is dropped by the `^[❯>▶►]` chrome filter below; this
  // only removes the bare duplicate. Require a substantial length so a short
  // echo can't accidentally suppress a short line of real prose.
  const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const inputEchoes = new Set();
  for (let i = from; i < menuRef; i++) {
    const m = (lines[i] || '').trim().match(/^[❯>▶►]\s+(\S.*)$/);
    if (m) { const echo = norm(m[1]); if (echo.length >= 12) inputEchoes.add(echo); }
  }

  const prose = [];
  let inTodo = false; // inside a TodoWrite widget block (summary → footer)
  for (let i = from; i < menuRef; i++) {
    const line = lines[i] || '';
    if (isWidget(line)) break; // reached the question/menu widget
    const t = line.replace(/^\s*●\s*/, '').trim();
    if (!t) { inTodo = false; continue; } // blank line closes any todo block
    if (inTodo) {
      if (TODO_FOOTER_RE.test(t)) inTodo = false; // consume the footer, then exit
      continue;
    }
    if (TODO_SUMMARY_RE.test(t)) { inTodo = true; continue; }
    if (TODO_FOOTER_RE.test(t)) continue;    // stray footer (block opened off-window)
    if (SPINNER_STATUS_RE.test(t)) continue; // spinner telemetry line
    if (SEPARATOR_RE.test(t) || CHROME_RE.test(t) || KEYBOARD_HINT_RE.test(t) || /^[❯>▶►]/.test(t)) continue;
    if (inputEchoes.has(norm(t))) continue;  // queued / echoed user input
    if (!looksLikeProse(t)) continue;
    prose.push(t);
  }
  const preamble = prose.join(' ').replace(/\s+/g, ' ').trim();
  return { preamble, complete: start >= 0 && preamble.length > 0 };
}

// Whether a transcript text flush is (substantially) the same prose we already
// surfaced as a preamble — used to suppress the post-answer duplicate. The
// screen capture can have minor glyph glitches, so compare word-overlap rather
// than requiring equality.
export function preambleMatchesText(preamble, text) {
  if (!preamble || !text) return false;
  const words = (s) => new Set((s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []));
  const a = words(preamble), b = words(text);
  if (a.size < 6 || b.size < 6) return false;
  let common = 0;
  for (const w of b) if (a.has(w)) common++;
  // max() denominator (not min()) so a short preamble that merely appears
  // inside a longer, genuinely-different message doesn't score as a match —
  // both sides must be substantially the same set of words.
  return common / Math.max(a.size, b.size) >= 0.5;
}

// Classify a screen (already ANSI-stripped) as one of the prompt kinds we
// know how to respond to. Returns `null` if the screen does not look like a
// prompt — false negatives are preferred over false positives, since false
// positives spam the chat with "claude is asking" messages mid-response.
export function classifyScreen(screen, { bufferTruncated = false } = {}) {
  if (!screen) return null;
  screen = stripPromptBidi(stripQueuedWidget(screen));
  const allLines = collapseBlankRuns(screen.split('\n').map(l => l.trimEnd()));
  // Restrict to the bottom of the buffer so older redraws don't contaminate
  // the match (e.g. an old ❯ from a prior screen above the actual prompt).
  const lines = allLines.slice(-SCREEN_TAIL_LINES);
  const questionAbove = (index) => {
    const fullIndex = allLines.length - lines.length + index;
    const result = collectQuestionLinesAbove(allLines, fullIndex);
    const context = collapseBlankRuns(allLines.slice(0, fullIndex)).join('\n').trim();
    // Keep the concise heading, but include the WHOLE captured context when
    // a border/line limit cropped it. This avoids guessing whether a border
    // belonged to a modal or to a command. Blank redraw rows lose no content.
    result.context = result.complete ? undefined : context;
    result.complete &&= !!result.lines.join('').trim() && !bufferTruncated
      && context.length <= 8000 && allLines.length <= SCREEN_TAIL_LINES;
    return result;
  };
  // A numbered menu's result. Claude's question tool, drawn whole, is complete
  // on its own evidence (`whole`), not on what the capture holds above it.
  const numberedPrompt = (question, context, opts, optionRows) => {
    const whole = isWholeQuestionTool(lines, optionRows, opts);
    return {
      kind: 'numbered', question, context: whole ? undefined : context.context,
      questionComplete: whole || context.complete,
      options: opts, freeTextIdx: detectFreeTextIdx(opts),
    };
  };

  // Yes/No — search only the sliced `lines` (last SCREEN_TAIL_LINES) so a
  // stale [y/N] in older scrollback can't preempt a real menu at the
  // bottom of the screen.
  {
    const matchLineIdx = lines.findLastIndex(l => l.trim());
    const lastLine = lines[matchLineIdx] || '';
    const match = lastLine.match(YN_RE);
    if (match && /\?\s*$/.test(lastLine.slice(0, match.index)) && !lastLine.slice(match.index + match[0].length).trim()) {
      const context = questionAbove(matchLineIdx + 1);
      const question = context.lines.join(' ').trim();
      return {
        kind: 'yes-no',
        questionComplete: context.complete,
        context: context.context,
        question: question.replace(YN_RE, '').trim() || question,
        options: [
          { key: 'y', label: 'Yes' },
          { key: 'n', label: 'No' },
        ],
        freeTextIdx: null,
      };
    }
  }

  // Numbered selection. The buffer can contain multiple numbered runs (e.g.
  // a numbered list inside plan prose AND the bypass-permissions confirmation
  // menu); look at every run and pick the one that passes the menu guard,
  // preferring runs closer to the bottom of the screen.
  {
    const runs = collectAllRuns(lines, NUMBERED_LINE_RE);
    for (const run of runs.reverse()) {
      if (run.length < 2) continue;
      const opts = run.matches.map(m => ({ key: m[1], label: squashSpaces(m[2]) }));
      // Reject the run if any option looks like TUI chrome (tool-call
      // status lines, separators) or is wrapped prose rather than a real
      // menu item.
      if (!opts.every(o => looksLikeMenuOption(o.label))) continue;
      // claude's TUI sometimes glues the FIRST numbered option onto the line
      // above the run — e.g. the theme picker renders as
      //   "To change this later, run /theme  1. Auto (match terminal)"
      //   "2. Dark mode ✔ (current)"
      // Without recovering option 1 the user picks "1" expecting Auto and
      // gets Dark mode (reply index 1 → opt[0] which is screen "2.").
      const firstNum = parseInt(run.matches[0][1], 10);
      const context = questionAbove(run.startIdx);
      let questionLines = context.lines;
      let recoveredFirstOption = false;
      if (Number.isFinite(firstNum) && firstNum === 2 && questionLines.length > 0) {
        const lastQ = questionLines[questionLines.length - 1];
        // Greedy `(.*)` so we anchor on the LAST "1." on the line — the
        // heading text itself can legitimately contain "1." earlier.
        const tail = lastQ.match(/(.*)\b1[.)]\s+(.+?)\s*$/);
        if (tail) {
          const headBeforeOption = tail[1].trim();
          const recoveredLabel = tail[2].trim();
          if (recoveredLabel && headBeforeOption) {
            opts.unshift({ key: '1', label: recoveredLabel });
            questionLines[questionLines.length - 1] = headBeforeOption;
            recoveredFirstOption = true;
          }
        }
      }
      const question = squashSpaces(questionLines.join(' '));
      // Reject when the question text contains TUI chrome glyphs — this
      // means the "question" is actually garbled status/response output,
      // not a real interactive prompt.
      if (CHROME_RE.test(question)) continue;
      const aboveLooksInterrogative = /[?:]\s*$/.test(question);
      // The `❯` glyph specifically marks claude's TUI selection cursor.
      // It can land on ANY option (the runtime `/theme` picker, for
      // example, opens with the cursor on the current theme — option 2
      // in a fresh install), so checking only the first line of the run
      // misses pickers whose heading isn't interrogative.
      const anyItemMarked = runHasSelectionMarker(lines, run);
      if (aboveLooksInterrogative || anyItemMarked || recoveredFirstOption) {
        const login = recoveredFirstOption ? null : loginSelect(questionLines, opts);
        if (login) {
          return { kind: 'numbered', question: login.question, questionComplete: true, options: login.options, freeTextIdx: detectFreeTextIdx(login.options) };
        }
        const optionRows = recoveredFirstOption ? [] : run.matches.map((_, j) => run.startIdx + j);
        return numberedPrompt(question, context, opts, optionRows);
      }
    }
    // Fallback: sparse numbered runs (AskUserQuestion-style menus where
    // each numbered option header is followed by 1+ indented description
    // lines). Iterate bottom-first so a menu near the bottom of the screen
    // wins over an unrelated numbered list higher up.
    const sparseRuns = collectSparseNumberedRuns(lines);
    for (const run of sparseRuns.reverse()) {
      const opts = run.matches.map((m, j) => {
        const opt = { key: m[1], label: squashSpaces(m[2]) };
        // Capture the indented description line(s) between this option header
        // and the next — AskUserQuestion renders a per-option explanation the
        // user needs before choosing. Stop at a separator, the next option, or
        // a chrome line.
        const from = run.indices[j] + 1;
        const to = j + 1 < run.indices.length ? run.indices[j + 1] : from + 4;
        const desc = [];
        for (let k = from; k < to && k < lines.length; k++) {
          const t = (lines[k] || '').trim();
          if (!t) continue;
          if (SEPARATOR_RE.test(t) || NUMBERED_LINE_RE.test(lines[k])) break;
          if (!looksLikeRealMenuItem(t)) continue;
          desc.push(t);
        }
        if (desc.length) opt.description = desc.join(' ');
        return opt;
      });
      if (!opts.every(o => looksLikeMenuOption(o.label))) continue;
      const context = questionAbove(run.startIdx);
      const question = squashSpaces(context.lines.join(' '));
      if (CHROME_RE.test(question)) continue;
      const aboveLooksInterrogative = /[?:]\s*$/.test(question);
      const anyItemMarked = run.indices.some(idx => /^[\s]*[❯>▶►]/.test(lines[idx] || ''));
      if (aboveLooksInterrogative || anyItemMarked) {
        return numberedPrompt(question, context, opts, run.indices);
      }
    }
  }

  // Lettered selection — same guard, same all-runs handling.
  {
    const runs = collectAllRuns(lines, LETTERED_LINE_RE);
    for (const run of runs.reverse()) {
      if (run.length < 2) continue;
      const opts = run.matches.map(m => ({ key: m[1].toLowerCase(), label: squashSpaces(m[2]) }));
      if (!opts.every(o => looksLikeMenuOption(o.label))) continue;
      const context = questionAbove(run.startIdx);
      const question = squashSpaces(context.lines.join(' '));
      if (CHROME_RE.test(question)) continue;
      const aboveLooksInterrogative = /[?:]\s*$/.test(question);
      const anyItemMarked = runHasSelectionMarker(lines, run);
      if (aboveLooksInterrogative || anyItemMarked) {
        return { kind: 'lettered', question, context: context.context, questionComplete: context.complete, options: opts, freeTextIdx: detectFreeTextIdx(opts) };
      }
    }
  }

  // Arrow menu — a line whose first non-blank is a marker (❯/>/▶), followed
  // by sibling lines at the same indent that look like real menu items.
  // Sibling lines that look like keyboard-shortcut hints (e.g. "shift+tab
  // to approve with this feedback", "ctrl-g to edit in VS Code") get
  // filtered so they don't pollute the menu.
  {
    // Find the first arrow marker that isn't a folded-paste widget. Skipping
    // (rather than rejecting outright at the first marker) means a real menu
    // appearing alongside a folded paste in the same buffer is still detected,
    // regardless of which renders first.
    const markerIdx = lines.findIndex(l => {
      const mm = l.match(ARROW_MENU_MARKER_RE);
      return mm && !isPasteFoldLine(mm[3].trim());
    });
    if (markerIdx >= 0) {
      const m = lines[markerIdx].match(ARROW_MENU_MARKER_RE);
      const indent = m[1].length;
      const firstLabel = m[3].trim();
      // Reject when the marker line itself doesn't look like a menu item —
      // catches the false positive where claude's TUI uses ❯ as the input-
      // box prompt indicator surrounded by separators and status chrome.
      // The length bound additionally rejects the input field's wrapped
      // first line (~110+ chars), which stripInputBox normally removes but
      // we guard here too in case colour stripping ever misses it.
      if (looksLikeMenuOption(firstLabel) && !isPasteFoldLine(firstLabel)) {
        const items = [{ label: firstLabel, selected: true }];
        for (let i = markerIdx + 1; i < lines.length; i++) {
          const line = lines[i];
          const sm = line.match(/^(\s*)(.*)$/);
          if (!sm) break;
          if (sm[1].length < indent) break;
          const rest = sm[2].replace(/^[❯>▶►]\s*/, '').trim();
          if (!rest) break;
          if (!looksLikeMenuOption(rest)) break;
          if (isKeyboardHintLine(rest)) break;
          if (isPasteFoldLine(rest)) break;
          items.push({ label: rest, selected: false });
          if (items.length >= 20) break; // sanity
        }
        if (items.length >= 2) {
          // Require a non-empty plausible question line above the marker.
          // Real menus have a question; the TUI welcome screen doesn't. Strip
          // any arrow marker before testing, and drop folded-paste widget lines
          // so a paste sitting above a real menu doesn't leak "[Pasted text …]
          // paste again to expand" into the surfaced question.
          const aboveLines = lines.slice(0, markerIdx)
            .map(l => { const mm = l.match(ARROW_MARKER_RE); return (mm ? mm[3] : l).trim(); })
            .filter(l => l && !isPasteFoldLine(l));
          const context = questionAbove(markerIdx);
          const question = aboveLines.slice(-2).join(' ').trim();
          if (question && looksLikeRealMenuItem(question)) {
            const fullContext = collapseBlankRuns(allLines.slice(0, allLines.length - lines.length + markerIdx)).join('\n').trim();
            return { kind: 'arrow-menu', question, context: aboveLines.length > 2 ? fullContext : context.context, questionComplete: context.complete, options: items, freeTextIdx: detectFreeTextIdx(items) };
          }
        }
      }
    }
  }

  return null;
}

// True if any of the lines covered by `run` starts with a TUI selection
// marker (❯, >, ▶, ►). Used by the numbered/lettered detectors to accept
// a run on the strength of the cursor glyph alone — without this, pickers
// whose heading isn't interrogative (e.g. `/theme`, `/model`) are missed
// whenever the cursor isn't sitting on option 1.
function runHasSelectionMarker(lines, run) {
  for (let i = 0; i < run.length; i++) {
    const line = lines[run.startIdx + i] || '';
    if (/^[\s]*[❯>▶►]/.test(line)) return true;
  }
  return false;
}

// Reconstruct numbered menus whose options are split by description lines.
// Claude's AskUserQuestion-style prompts often render each option on its
// own line followed by 1+ indented description lines (and sometimes blank
// lines between options) — every numbered line ends up in its own length-1
// run, so `collectAllRuns` followed by `run.length < 2` skips them all,
// and the arrow-menu fallback slurps the descriptions as siblings.
//
// Reconstruct by walking every line and collecting NUMBERED_LINE_RE hits
// whose keys form a strict 1..N sequence (1, then 2, then 3, …) with no
// separator line in between. Each maximal in-sequence stretch becomes a
// sparse "run" with `length >= 2` so the consumer can apply the usual
// menu-context guards.
function collectSparseNumberedRuns(lines) {
  const runs = [];
  let cur = []; // { idx, m, key }
  function flush() {
    if (cur.length >= 2) {
      runs.push({
        length: cur.length,
        matches: cur.map(h => h.m),
        indices: cur.map(h => h.idx),
        startIdx: cur[0].idx,
      });
    }
    cur = [];
  }
  for (let i = 0; i < lines.length; i++) {
    if (SEPARATOR_RE.test(lines[i].trim())) { flush(); continue; }
    const m = lines[i].match(NUMBERED_LINE_RE);
    if (!m) continue;
    const key = parseInt(m[1], 10);
    if (!Number.isFinite(key)) continue;
    if (cur.length === 0) {
      if (key === 1) cur.push({ idx: i, m, key });
    } else if (key === cur.length + 1) {
      cur.push({ idx: i, m, key });
    } else {
      flush();
      if (key === 1) cur.push({ idx: i, m, key });
    }
  }
  flush();
  return runs;
}

// Find every maximal run of consecutive lines matching `re`. Returns an
// array of { length, matches, startIdx } in document order. Used by the
// numbered and lettered detectors so we can pick the run that actually has
// menu context (question/marker) rather than always taking the longest.
function collectAllRuns(lines, re) {
  const runs = [];
  let cur = [];
  let curStart = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(re);
    if (m) {
      if (cur.length === 0) curStart = i;
      cur.push(m);
    } else if (cur.length > 0) {
      runs.push({ length: cur.length, matches: cur, startIdx: curStart });
      cur = [];
      curStart = -1;
    }
  }
  if (cur.length > 0) runs.push({ length: cur.length, matches: cur, startIdx: curStart });
  return runs;
}

// Detect URLs the user might need to act on (OAuth, "open in browser", etc).
// `[\s,)]|$` end-anchor stops the match at trailing punctuation/whitespace
// without requiring a word boundary, since URLs end in characters that don't
// always satisfy \b cleanly.
const URL_RE = /https?:\/\/[^\s<>"')\]}]+/g;

// Compact form of screen text: lowercased, all whitespace and apostrophes
// removed. Claude's TUI renders some lines with per-character escape
// sequences (e.g. the shimmer animation on the post-login "Press Enter to
// continue…" line), which the column-aware stripAnsi necessarily turns into
// letter-spaced text ("P r e s s   E n t e r …") — a `\s+`-between-WORDS
// regex never matches those. All cue/readiness matching therefore runs on
// this compact form (the same trick isIdleReadyScreen has always used for
// "esctointerrupt").
export function compactScreenText(s) {
  return String(s || '').toLowerCase().replace(/[\s']+/g, '');
}

// Phrases claude prints when it wants the user to type/paste something
// outside of a structured menu. Used to distinguish a screen the user must
// act on (e.g. paste an OAuth code) from idle status chrome. Compact-form
// tokens (see compactScreenText), grouped under a canonical name that feeds
// the screen-update dedup signature. Grouping matters: the /login wizard's
// screen carries several of these phrases at once and repaints as the user
// acts (pasting the code can scroll "Paste code here" away while "use the
// URL below" stays) — with per-phrase tokens the signature flapped between
// them and the SAME sign-in screen was re-sent as a duplicate card. The
// 'oauth' group is one screen in every state; 'pressenter' is a genuinely
// different screen (post-login acknowledgment) and must stay distinct.
// 'pressenter' is checked first: the post-login acknowledgment screen can
// still carry OAuth phrases in scrollback, and classifying it as 'oauth'
// would suppress the press-enter transition the auto-Enter path needs.
const INPUT_CUE_GROUPS = [
  ['pressenter', ['pressenter', 'entertocontinue']],
  ['oauth', ['pastecode', 'copytheurl', 'usetheurl', 'browserdidntopen']],
];

// Returns the canonical cue group present on the screen, or '' when none is.
export function findInputCue(screen) {
  const compact = compactScreenText(screen);
  const hit = INPUT_CUE_GROUPS.find(([, tokens]) => tokens.some(t => compact.includes(t)));
  return hit ? hit[0] : '';
}

// Cues for which the bridge auto-sends Enter on the user's behalf. Kept
// narrow on purpose — only matches phrasing where claude is explicitly
// waiting for an acknowledgment keystroke ("press enter to continue" /
// "press enter to dismiss"), NOT "paste code here" or other prompts that
// need real input. Compact-form (see compactScreenText): the post-login
// line is shimmer-animated and arrives letter-spaced after ANSI strip, so
// a word-spaced regex never fires on exactly the screen this exists for.
export const AUTO_ENTER_COMPACT_RE = /pressenterto(continue|dismiss|acknowledge|proceed)/;

// Compact-form signals that a press-Enter acknowledgment is a LOGIN SUCCESS
// screen — used to finish the /login-from-print flow (auto-return to
// non-interactive mode, see _accountFlowReturnToPrint in index.js).
export const LOGIN_SUCCESS_COMPACT_RE = /loginsuccessful|loggedinas/;

// True only when a login-success token sits within the few lines just above
// (or on) the press-Enter cue line. A whole-screen match is not enough
// (Bugbot, PR #162): a resumed session repaints its old transcript into the
// tail, and stale "Login successful" text in that scrollback would let a
// LATER unrelated acknowledgment cue trigger a spurious switch back to
// print mode. Same cue-window rule the ✅ result-line formatter uses.
const LOGIN_SUCCESS_CUE_WINDOW = 4;
export function loginSuccessNearAutoEnterCue(screen) {
  const lines = String(screen || '').split('\n').map(l => l.trim()).filter(Boolean);
  let cueIdx = lines.findIndex(l => AUTO_ENTER_COMPACT_RE.test(compactScreenText(l)));
  if (cueIdx < 0) {
    // The auto-Enter decision matches the WHOLE compacted screen, so a cue
    // wrapped across two lines (narrow terminal, shimmer letter-spacing)
    // still auto-Enters — this locator must find it too, or the flow would
    // acknowledge the success screen and then never return to print mode
    // (Bugbot, PR #162). One join of adjacent lines covers a single wrap;
    // the phrase is too short to span three.
    cueIdx = lines.findIndex((l, i) =>
      i + 1 < lines.length && AUTO_ENTER_COMPACT_RE.test(compactScreenText(l + lines[i + 1])));
  }
  if (cueIdx < 0) return false;
  const nearby = lines.slice(Math.max(0, cueIdx - LOGIN_SUCCESS_CUE_WINDOW), cueIdx + 1).join('\n');
  return LOGIN_SUCCESS_COMPACT_RE.test(compactScreenText(nearby));
}

export function extractUrls(text) {
  return [...new Set(text.match(URL_RE) || [])];
}

// Iteratively rejoin URLs that claude wrapped at terminal width. We only
// merge a `\n` into a URL when the next line begins with characters that
// can only be URL continuation: the whole line is URL-safe chars with no
// spaces, so prose that follows a URL ("Paste code here >") stays on its own
// line.
export function unwrapUrls(text) {
  const URL_HEAD = /(https?:\/\/[A-Za-z0-9=&/%+\-._~?#:@!*'(),;$]+)\n(?!https?:\/\/)([A-Za-z0-9=&/%+\-._~?#:@!*'(),;$]+)(?=\n|$)/g;
  let prev;
  let out = text;
  do {
    prev = out;
    out = out.replace(URL_HEAD, '$1$2');
  } while (out !== prev);
  return out;
}

// Screen text with wrapped URLs rejoined (lines trimmed first so the TUI's
// indentation does not block the join).
export function unwrapScreenUrls(screen) {
  return unwrapUrls(String(screen || '').split('\n').map(l => l.trim()).join('\n'));
}

// A URL shorter than this is never treated as a repaint cut of a longer one:
// /path and /path?x=1 are different links, whereas a mid-repaint capture of a
// long OAuth URL is cut well past this length.
const MIN_CUT_URL_LEN = 80;

// Whether u is a repaint cut of v (a truncated copy of the same link).
export function isCutOf(u, v) {
  return v !== u && u.length >= MIN_CUT_URL_LEN && v.startsWith(u);
}

// Drop URLs that are a cut of another URL on the same screen (a repaint
// artefact left in the buffer beside the full link), so the one the user is
// handed is always the complete one.
export function dropCutUrls(urls) {
  return urls.filter(u => !urls.some(v => isCutOf(u, v)));
}

// Of allUrls (unwrapped, from one settled screen), the ones not yet
// in surfaced. An exact match is not new, and neither is a cut of a link
// already sent, but a fuller URL extending a cut that was sent IS (the cut
// was unusable). Two sign-in attempts differ inside the query (state,
// challenge), never by a prefix.
export function newUrlsAgainst(surfaced, allUrls) {
  const seen = [...surfaced];
  return allUrls.filter(u => !seen.some(v => v === u || isCutOf(u, v)));
}

// The web addresses Claude marks as links in raw terminal output, each with
// the text of its first drawn row. Claude draws a URL as a terminal hyperlink
// (OSC 8), and each drawn row carries the whole address as its target,
// however the visible text is wrapped.
export function extractLinks(raw) {
  // eslint-disable-next-line no-control-regex
  const LINK_RE = /\x1b\]8;[^;\x07\x1b]*;(https?:\/\/[^\x07\x1b\s]+)(?:\x07|\x1b\\)([\s\S]*?)\x1b\]8;;(?:\x07|\x1b\\)(?=([^\n]*))/g;
  const links = new Map();
  const text = String(raw || '');
  for (const m of text.matchAll(LINK_RE)) {
    if (!links.has(m[1])) links.set(m[1], { url: m[1], head: stripAnsi(m[2]).trim(), glued: [] });
    // Text drawn straight after the link with no gap: on the stripped screen
    // it reads as more of the address, but the link had already ended. The
    // row is stripped from its start so cursor columns are counted as on
    // the screen.
    const closeEnd = m.index + m[0].length;
    const row = text.slice(text.lastIndexOf('\n', closeEnd - 1) + 1, closeEnd);
    // eslint-disable-next-line no-control-regex
    const after = stripAnsi(row + m[3].split(/\x1b\]8;/)[0]).slice(stripAnsi(row).length).match(/^\S+/)?.[0];
    const link = links.get(m[1]);
    if (after && !link.glued.includes(after)) link.glued.push(after);
  }
  return [...links.values()];
}

// Where a URL that was joined from several screen rows breaks: the offset in
// the URL at which each row but the last ends. Empty when the URL sits on a
// single row or cannot be found laid out over consecutive rows.
function rowBreaks(url, lines) {
  for (let i = 0; i < lines.length; i++) {
    for (let at = lines[i].indexOf('http'); at >= 0; at = lines[i].indexOf('http', at + 1)) {
      const first = lines[i].slice(at);
      if (first.length >= url.length || !url.startsWith(first)) continue;
      const breaks = [];
      let off = first.length;
      for (let j = i + 1; off < url.length && j < lines.length; j++) {
        const rest = url.slice(off);
        breaks.push(off);
        if (lines[j].startsWith(rest)) return breaks;
        if (!lines[j] || !rest.startsWith(lines[j])) break;
        off += lines[j].length;
      }
    }
  }
  return [];
}

// Swap a URL read off the screen text for the link target it was drawn from.
// The text is rebuilt from wrapped rows by guesswork: it can stop short at a
// wrap, or take in a word from the row below ("…state=abcHold"). The target
// is exact. A URL is swapped only when the screen shows it is that link
// misread; any other is kept as read.
export function preferLinkTargets(urls, links = [], screen = '') {
  const lines = String(screen || '').split('\n').map(l => l.trim());
  const byLength = [...links].sort((a, b) => b.url.length - a.url.length);
  const exact = u => links.find(l => l.url === u);
  // The text ran on past the link: more was drawn straight after it, or the
  // URL was joined from rows and a row end falls exactly where the link ends.
  const overrun = u => {
    // Text drawn straight after the link's end on its own row.
    const glue = byLength.find(l => u.startsWith(l.url) && (l.glued || []).some(g => {
      const tail = u.slice(l.url.length);
      return tail && (tail.startsWith(g) || g.startsWith(tail));
    }));
    if (glue) return glue;
    // Shown whole on one row somewhere: a real address, however else it wraps.
    if (lines.some(l => extractUrls(l).includes(u))) return null;
    const breaks = rowBreaks(u, lines);
    return byLength.find(l => u.startsWith(l.url) && breaks.includes(l.url.length));
  };
  // The text stopped short: it holds the link's whole first row, and one
  // link alone continues it.
  const cut = u => {
    const longer = links.filter(l => l.head && l.url.startsWith(l.head) && u.startsWith(l.head) && l.url.startsWith(u));
    return longer.length === 1 ? longer[0] : null;
  };
  return [...new Set(urls.map(u => (exact(u) || overrun(u) || cut(u))?.url || u))];
}

// The URLs on a settled screen, whole: wrapped rows rejoined, each corrected
// against the links drawn in the same output, repaint cuts dropped.
export function screenUrlList(screen, links = []) {
  return dropCutUrls(preferLinkTargets(extractUrls(unwrapScreenUrls(screen)), links, screen));
}

// "Idle and ready for input" detection for a freshly-resumed iv session.
//
// After `claude --resume` (and any auto-compaction) finishes, the TUI sits
// at an empty input box with an idle status line — and crucially, NO "esc to
// interrupt" hint (that hint is only shown while a turn or a compaction is
// actively running). The bridge gates the first post-resume message on this
// state so the message isn't typed into a still-loading TUI and dropped.
//
// We match against a whitespace-stripped, lowercased copy of the screen tail.
// claude's TUI renders inter-word gaps with cursor-forward escapes that
// stripAnsi turns into a variable number of spaces (and sometimes none), so
// "esc to interrupt" can arrive as "esctointerrupt"; collapsing whitespace
// makes the match robust to that.
const READY_WORKING_TOKEN = 'esctointerrupt';
const READY_IDLE_TOKENS = [
  'shift+tabtocycle',
  'shifttabtocycle',
  'forshortcuts',
  'bypasspermissionson',
];

// Logged-out TUI status footer ("Not logged in · Please run /login" /
// "Not logged in · Run /login" / "Login reached its time limit · Please run
// /login"): idle in every way that matters — it accepts
// typed slash commands. A resumed-while-logged-out session never shows the
// normal idle footer, so without this a parked /login only ran at the 120s
// hardcap while the user's retries all bounced off "the session is still
// resuming". Matched deliberately tightly (Bugbot, PR #162): the exact
// status-line form including the `·` separator and the /login command — NOT
// a bare "not logged in", which appears in ordinary conversation text (a
// resumed session repaints its old transcript into the tail, and transcripts
// legitimately discuss login states) — and only within the bottom few
// non-blank lines, where a status footer can actually live.
const READY_LOGGED_OUT_RE = /(?:notloggedin|loginreacheditstimelimit)·(?:pleaserun|run)\/login/;
const LOGGED_OUT_FOOTER_LINES = 5;

export function isIdleReadyScreen(rawBuffer) {
  if (!rawBuffer) return false;
  const screen = stripAnsi(stripInputBox(rawBuffer));
  const tail = screen.split('\n').slice(-SCREEN_TAIL_LINES).join('\n');
  const compact = compactScreenText(tail);
  // A turn or compaction is in progress — not ready, regardless of any idle
  // status text that may still be on screen (the working state shows both).
  if (compact.includes(READY_WORKING_TOKEN)) return false;
  // Require a positive idle-status signal so the blank pre-render screen right
  // after spawn (no status line yet) doesn't read as "ready".
  if (READY_IDLE_TOKENS.some(t => compact.includes(t))) return true;
  const bottom = compactScreenText(
    tail.split('\n').filter(l => l.trim()).slice(-LOGGED_OUT_FOOTER_LINES).join('\n')
  );
  return READY_LOGGED_OUT_RE.test(bottom);
}

// What raw output puts on the screen, as compact text: '' for output that
// draws nothing, such as window titles, mode switches and character sets.
// eslint-disable-next-line no-control-regex -- the control range is the point
const UNDRAWN_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()*+][0-9A-Za-z]|[\x00-\x08\x0e-\x1a\x7f]/g;
// An escape code at the end of a chunk whose rest is still to come. The limit
// is for a title that never ends: it must not swallow what follows for good.
// eslint-disable-next-line no-control-regex -- the control range is the point
const UNFINISHED_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]{0,4096}\x1b?|[()*+])?$/;
// The screen or a row cleared, or another screen put in its place. (Clearing the
// rest of a row is part of how Claude draws the hints.)
// eslint-disable-next-line no-control-regex -- the control range is the point
export const SCREEN_CLEARED_RE = /\x1b\[(?:[0-3]?J|[12]K)|\x1b\[\?(?:47|1047|1049)[hl]|\x1bc/;
export const drawnText = (raw) => compactScreenText(stripAnsi(stripInputBox(raw.replace(UNDRAWN_RE, ''))));

// Claude draws a permission dialog's question and its Yes in one go. Both are
// needed: Claude's own prose says "do you want to" often enough.
const PERMISSION_QUESTION = 'doyouwantto';
const PERMISSION_DIALOG_RE = /doyouwantto.{0,600}?1[.)]yes/;
// Enough compact text to hold a dialog that arrives in several chunks.
const DIALOG_TAIL_CHARS = 1000;
// How long a dialog just drawn keeps input out on its own. By then the
// detector has read it, or Claude's PermissionRequest hook has reported it.
const DIALOG_JUST_DRAWN_MS = 3000;

// The compact text drawn after the last complete drawing of a prompt's options,
// or null when they are not all there (a yes-no prompt has none).
function drawnBelow(drawn, prompt) {
  const labels = prompt.options.map((o) => compactScreenText(o.label));
  for (let from = drawn.lastIndexOf(labels[0]); from >= 0; from = from ? drawn.lastIndexOf(labels[0], from - 1) : -1) {
    let end = from;
    for (const label of labels) {
      const at = end < 0 ? -1 : drawn.indexOf(label, end);
      end = at < 0 ? -1 : at + label.length;
    }
    if (end >= 0) return drawn.slice(end);
  }
  return null;
}

export function samePrompt(a, b) {
  return !!a && !!b && a.kind === b.kind && a.question === b.question
    && a.options.length === b.options.length
    && a.options.every((o, i) => o.key === b.options[i].key && o.label === b.options[i].label);
}

// What was drawn from the menu cursor on, or '' without one.
const fromCursor = (drawn) => (drawn.includes('❯') ? drawn.slice(drawn.lastIndexOf('❯')) : '');

// Watches a stream of PTY bytes, accumulates the screen, and emits `prompt`
// events when classifyScreen detects one after a brief idle period. The idle
// gate prevents the detector from firing mid-render (when the screen is
// transiently in an ambiguous state). Also emits `screen-update` events for
// free-text TUI screens that don't classify as a structured menu but contain
// URLs or input cues the user needs to see (e.g. /login OAuth URL screen).
export class PromptDetector extends EventEmitter {
  constructor({ idleMs = 300, bufferLimit = 16384, inputBoxOpen = () => false } = {}) {
    super();
    // Whether the terminal shows Claude's input box with the cursor in it.
    this.inputBoxOpen = inputBoxOpen;
    this.idleMs = idleMs;
    this.bufferLimit = bufferLimit;
    this.buf = '';
    this.bufferTruncated = false;
    this.promptIncomplete = false;
    this.cancelling = false;
    this.onCancelled = null;
    this.timer = null;
    this.lastEmitted = null;
    this.lastScreenUpdateSig = null;
    this.lastScreenUpdateUrls = null;
    this.lastUnclassifiedSig = null;
    // The prompt last read off the screen, and the raw output since. Unlike
    // buf, reset() keeps both: a transcript update must not hide that the
    // screen has moved on (promptStillShown).
    this.shown = null;
    this.shownBelow = null;
    this.shownCursor = '';
    this.outputSince = '';
    this.dialogTail = '';
    this.unfinishedEscape = '';
    this.dialogDrawnAt = -Infinity;
    // Set while an answer's keys move a menu's cursor: those redraws are not
    // read as prompts.
    this.answering = false;
  }

  feed(chunk) {
    this.outputSince = (this.outputSince + chunk).slice(-this.bufferLimit);
    // Output can be cut anywhere. Half an escape code would count as text in
    // the middle of the dialog's wording, so it waits for the next chunk.
    const raw = this.unfinishedEscape + chunk;
    this.unfinishedEscape = raw.match(UNFINISHED_ESCAPE_RE)?.[0] ?? '';
    const recent = this.dialogTail + drawnText(raw.slice(0, raw.length - this.unfinishedEscape.length));
    const dialogDrawn = PERMISSION_DIALOG_RE.test(recent);
    if (dialogDrawn) this.dialogDrawnAt = Date.now();
    this.dialogTail = dialogDrawn ? '' : recent.slice(-DIALOG_TAIL_CHARS);
    this.buf += chunk;
    if (this.buf.length > this.bufferLimit) {
      this.buf = this.buf.slice(-this.bufferLimit);
      this.bufferTruncated = true;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this._check(), this.idleMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  _check() {
    this.timer = null;
    if (this.answering) return;
    // Remove claude's input field (background-filled `❯ <user text>` lines)
    // BEFORE stripping ANSI, so the user's own wrapped/multi-line message
    // can't be misread as a `❯`-cursor menu. Then drop the queued-message
    // widget (type-ahead the user sent while claude was busy) so its
    // `❯ <text>` lines don't read as a menu in any classification path.
    const screen = stripQueuedWidget(stripAnsi(stripInputBox(this.buf)));
    if (this.cancelling) {
      // Writing Esc is not an acknowledgement. Old menu repaints must stay
      // unanswerable until a fresh idle screen confirms dismissal.
      if (this.inputBoxOpen()
        || (!classifyScreen(screen) && !looksLikeUnclassifiedMenu(screen) && isIdleReadyScreen(this.buf))) {
        this.confirmPromptDismissed();
      } else {
        this.buf = '';
      }
      return;
    }
    const r = classifyScreen(screen, { bufferTruncated: this.bufferTruncated });
    // A menu above an open input box is only quoted in the conversation, as
    // when a resumed chat is drawn again. It is no part of the next prompt.
    if ((r || looksLikeUnclassifiedMenu(screen)) && this.inputBoxOpen()) {
      this.buf = '';
      this.bufferTruncated = false;
      return;
    }
    if (r) {
      // A partial repaint cannot restore context lost from an earlier frame.
      // Keep this prompt blocked until the user cancels/reset clears it.
      this.promptIncomplete ||= r.questionComplete === false;
      if (this.promptIncomplete) r.questionComplete = false;
      const sig = `${r.kind}::${r.questionComplete}::${r.context || ''}::${r.question}::${r.options.map(o => o.label).join('|')}`;
      if (sig === this.lastEmitted) {
        // Judged by the new output alone: buf still holds the older drawing.
        const redrawn = classifyScreen(stripQueuedWidget(stripAnsi(stripInputBox(this.outputSince))));
        // Something else below its options means the screen moved on again.
        if (samePrompt(redrawn, this.shown) && drawnBelow(this.drawnSince(), this.shown) === this.shownBelow) {
          this.shownCursor = fromCursor(this.drawnSince());
          this.buf = '';
          this.outputSince = '';
        }
        return;
      }
      this.lastEmitted = sig;
      // Clear the accumulated buffer so a subsequent identical re-render of
      // the same prompt classifies to the same signature (and is suppressed).
      // If we kept appending, the question/options text would shift inside a
      // growing screen and the sig would diverge.
      this.buf = '';
      this.bufferTruncated = false;
      this.shown = { ...r, id: randomUUID() };
      this.shownBelow = drawnBelow(this.drawnSince(), this.shown);
      this.shownCursor = fromCursor(this.drawnSince());
      // The output so far is accounted for, unless a permission dialog follows
      // the prompt's own options.
      if (!this.shownBelow?.includes(PERMISSION_QUESTION)) {
        this.outputSince = '';
        // The prompt itself can read like such a dialog.
        if (!looksLikePermissionDialog(this.shown)) this.dialogDrawnAt = -Infinity;
      }
      this.emit('prompt', this.shown);
      return;
    }
    // No structured prompt — check for free-text TUI states the user
    // must see. We ONLY emit when claude is showing an input cue
    // ("paste code here", "press enter to continue", "browser didn't
    // open", etc) — i.e. claude is stuck waiting for a specific user
    // action outside the normal conversation. URLs alone are not enough
    // because regular assistant turns often contain URLs (and those
    // come through the transcript JSONL, so surfacing the raw PTY
    // screen on top duplicates and adds noisy status chrome).
    const cueText = findInputCue(screen);
    if (!cueText) {
      // No structured prompt and no known input cue. Last resort: if the
      // settled screen still looks like a selection menu the classifier
      // couldn't parse (e.g. option labels too long), surface it so the
      // user isn't left blind while the TUI waits for an answer.
      if (looksLikeUnclassifiedMenu(screen)) {
        const sig = screen.trim().slice(0, 300);
        if (sig !== this.lastUnclassifiedSig) {
          this.lastUnclassifiedSig = sig;
          this.promptIncomplete = true;
          this.buf = '';
          this.emit('unclassified-prompt', { screen });
        }
      }
      return;
    }
    // URLs are judged unwrapped and in full: the raw extraction stops at a
    // terminal wrap, and a wrapped OAuth URL's first line is identical on
    // every attempt. Link targets come from the raw output, before the
    // escapes that carry them are stripped.
    const links = extractLinks(this.buf);
    const urls = screenUrlList(screen, links);
    // Dedupe on the cue token + the URL set. The token identity (not just
    // cue presence) is critical because "Paste code here" and "Press Enter
    // to continue" are both input cues — without distinguishing them,
    // claude's post-login "Logged in / Press Enter to continue" screen is
    // silently suppressed while the OAuth URL is still in the scrollback.
    // A mid-repaint capture can cut a long URL short. A cut of a URL already
    // sent is a repaint of the same screen (suppressed), but the full URL
    // after a cut is NOT: the cut link was unusable, so the full one must
    // reach the user.
    const sig = `cue=${cueText}`;
    const prev = this.lastScreenUpdateUrls;
    if (sig === this.lastScreenUpdateSig && prev
        && urls.length === prev.length
        && urls.every(u => prev.some(v => v === u || isCutOf(u, v)))) return;
    this.lastScreenUpdateUrls = urls;
    this.lastScreenUpdateSig = sig;
    // Clear the accumulated buffer for the same reason the structured-prompt
    // path does (line 313 above): the buffer grows monotonically and
    // findInputCue returns the first token found anywhere in it. Without
    // this, a "Paste code here" cue persists in the buffer and overshadows
    // the later "Press Enter to continue" cue — the next `_check` recomputes
    // the same sig and silently suppresses the post-login screen.
    this.buf = '';
    this.emit('screen-update', { screen, urls, links, hasInputCue: true });
  }

  // Call after responding to a prompt so the SAME prompt text can fire again
  // later (otherwise repeated identical prompts would be silently dropped).
  // Also clears the screen-update dedup so the post-response screen (e.g.
  // /login OAuth URL after picking option 1) fires even if the previous
  // session surfaced the same URL.
  reset() {
    this.buf = '';
    this.bufferTruncated = false;
    // Transcript updates and partial repaints also call reset. Only the
    // confirmed idle path may clear lost-question evidence.
    this.lastEmitted = null;
    this.lastScreenUpdateSig = null;
    this.lastScreenUpdateUrls = null;
    this.lastUnclassifiedSig = null;
  }

  // Whether the screen still shows this prompt: it has been still long enough
  // to be read, this is the prompt read last, and nothing has been drawn since.
  // Reading the buffer again would not do. Claude sends only what changes on
  // its screen, so an old menu stays in the buffer after Claude has closed it
  // or turned it into the next question. A waiting menu draws nothing. Nor does
  // a screen that Claude has cleared and not drawn on yet, but the prompt is gone.
  promptStillShown(prompt) {
    return this.settled && samePrompt(prompt, this.shown) && this.drawnSince() === ''
      && !this.clearedSinceDrawn;
  }

  // Whether Claude has cleared the screen, or a row of it, and has drawn nothing
  // after that. Half an escape code is not drawn either.
  get clearedSinceDrawn() {
    const parts = this.outputSince.split(SCREEN_CLEARED_RE);
    return parts.length > 1 && drawnText(parts.at(-1).replace(UNFINISHED_ESCAPE_RE, '')) === '';
  }

  // The compact text drawn since the shown prompt was read.
  drawnSince() {
    return drawnText(this.outputSince);
  }

  // The same, row by row, without the empty ones. `earlier`: what outputSince
  // was at some point, to get only the rows drawn after that.
  drawnRowsSince(earlier = '') {
    const output = this.outputSince.startsWith(earlier) ? this.outputSince.slice(earlier.length) : this.outputSince;
    return stripAnsi(stripInputBox(output.replace(UNDRAWN_RE, ''))).split('\n').map(compactScreenText).filter(Boolean);
  }

  permissionDialogJustDrawn() {
    return Date.now() - this.dialogDrawnAt < DIALOG_JUST_DRAWN_MS;
  }

  // Whether the screen has been still long enough to be read.
  get settled() {
    return this.timer === null;
  }

  // Whether output that has not been read yet draws a menu, or what may be
  // one. A spinner or a status line is none.
  get menuBeingDrawn() {
    if (this.settled) return false;
    const screen = stripQueuedWidget(stripAnsi(stripInputBox(this.buf)));
    return !!classifyScreen(screen, { bufferTruncated: this.bufferTruncated }) || looksLikeUnclassifiedMenu(screen);
  }

  // Read the next drawing afresh, and report its prompt even if it is the same.
  allowRepeat() {
    this.lastEmitted = null;
    this.buf = '';
    this.bufferTruncated = false;
  }

  // The user has pressed keys in the terminal by hand, so whatever was held
  // about the prompt on it, a cancel in waiting included, no longer says what
  // the screen shows. Forget it all; the caller has Claude draw the screen
  // again, and that drawing is read as if it were the first.
  rereadFromScratch() {
    this.cancelling = false;
    this.promptIncomplete = false;
    this.onCancelled = null;
    this.lastEmitted = null;
    this.lastUnclassifiedSig = null;
    this.buf = '';
    this.bufferTruncated = false;
  }

  // A prompt the bridge answered another way has left the screen (an
  // interactive session's permission dialog, which Claude's PermissionRequest
  // hook put on a card with the exact tool input, and which Claude closed on
  // the card's answer): forget it, its incomplete mark included, so the next
  // prompt is judged on its own. Called only after the answer has reached
  // Claude (lib/permission-hook-cover.js PERMISSION_HOOK_FORGET_MS).
  forgetPrompt() {
    this.promptIncomplete = false;
    this.reset();
  }

  cancelPendingPrompt(onCancelled) {
    this.cancelling = true;
    this.promptIncomplete = true;
    this.onCancelled = onCancelled;
    this.buf = '';
  }

  // Call only after a fresh idle screen. Transcript result events can lag
  // PTY repaints, so they cannot acknowledge this prompt's dismissal.
  confirmPromptDismissed() {
    this.cancelling = false;
    this.promptIncomplete = false;
    const notify = this.onCancelled;
    this.onCancelled = null;
    this.reset();
    notify?.();
  }
}
