import { createHash } from 'node:crypto';
import { secretKindsIn } from './secret-scan.js';
import { stripPromptBidi } from './prompt-buttons.js';

// What an interactive session's terminal shows right now, as rows of text.
//
// The prompt detector reads Claude's output as a stream and never holds a
// whole screen: Claude redraws only what changes, so a late look at the
// stream finds half a menu. That is why some prompts cannot be shown in the
// chat. A terminal emulator fed the same output holds the screen a person at
// the keyboard would see, whatever was drawn and in whatever order.
//
// The emulator is an optional dependency at run time: a checkout whose
// install is a version behind still starts, and the capture commands say
// that the screen cannot be read.
let Terminal = null;
try {
  const mod = await import('@xterm/headless');
  Terminal = mod.Terminal || mod.default?.Terminal || null;
} catch { /* captures are unavailable */ }

// The rule above the box may carry a title. A numbered row is an option.
const INPUT_BOX_RULE_RE = /^─{10,}/;
const INPUT_BOX_ROW_RE = /^❯(?!\s*\d+[.)])/;

export class TerminalScreen {
  constructor({ cols = 120, rows = 40, TerminalImpl = Terminal } = {}) {
    this.term = TerminalImpl
      ? new TerminalImpl({ cols, rows, scrollback: 0, allowProposedApi: true })
      : null;
    // Captures waiting for the emulator to catch up; dispose() lets them go.
    this._waiting = new Set();
    // Writes the emulator has not parsed yet.
    this._unparsed = 0;
  }

  get available() {
    return !!this.term;
  }

  write(data) {
    if (!this.term) return;
    this._unparsed += 1;
    this.term.write(data, () => { this._unparsed -= 1; });
  }

  // Whether Claude is waiting for a message rather than asking something: the
  // terminal's cursor is in its input box, the `❯` row between two rules. A
  // menu or a dialog takes the place of the box, and text above it that only
  // quotes a menu can't hold the cursor. False when it can't be told.
  get inputBoxOpen() {
    if (!this.term || this._unparsed > 0) return false;
    const buffer = this.term.buffer.active;
    const row = (offset) => buffer.getLine(buffer.baseY + buffer.cursorY + offset)?.translateToString(true) ?? '';
    return INPUT_BOX_RULE_RE.test(row(-1)) && INPUT_BOX_ROW_RE.test(row(0)) && INPUT_BOX_RULE_RE.test(row(1));
  }

  resize(cols, rows) {
    if (!this.term || !(cols > 0) || !(rows > 0)) return;
    this.term.resize(cols, rows);
  }

  // The rows on the screen, top to bottom, without trailing spaces. Waits for
  // output already handed to the emulator, which parses it in the background.
  async rows() {
    if (!this.term) return null;
    await new Promise((resolve) => {
      const done = () => { this._waiting.delete(done); resolve(); };
      this._waiting.add(done);
      this.term.write('', done);
    });
    // The session may have ended while this waited.
    if (!this.term) return null;
    const buffer = this.term.buffer.active;
    const out = [];
    for (let y = 0; y < this.term.rows; y++) {
      out.push(buffer.getLine(buffer.baseY + y)?.translateToString(true) ?? '');
    }
    return out;
  }

  dispose() {
    this.term?.dispose();
    this.term = null;
    for (const done of [...this._waiting]) done();
  }
}

// A row that is nothing but a rule, as wide as the terminal. Shortened in the
// chat, where it would wrap into several lines on a phone.
const RULE_ROW_RE = /^(\s*)([─━═╌╍┄┅▔▁_-])\2{39,}\s*$/u;
const RULE_WIDTH = 40;

// A fingerprint of what the screen shows, to tell whether it has changed
// since the user last saw it.
export function screenFingerprint(rows) {
  return createHash('sha256').update((rows || []).map((r) => r.trimEnd()).join('\n')).digest('hex');
}

const HIDDEN_ROW = '[row hidden: it looks like it holds a secret]';
// A row that may be the rest of a long token wrapped from the row above.
const TOKEN_REST_RE = /^\S{16,}$/;

// Which rows to leave out: one that looks like it holds a secret, and both
// halves of one that the terminal's width cut in two, with whatever of it
// runs on below.
function secretRows(lines) {
  const kinds = lines.map((line) => secretKindsIn(line));
  const hidden = kinds.map((found) => found.length > 0);
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].trim() || !lines[i + 1].trim()) continue;
    // A kind of secret that neither row holds alone: the two are one, wrapped.
    const joined = secretKindsIn(lines[i].trimEnd() + lines[i + 1].trim());
    if (!joined.some((kind) => !kinds[i].includes(kind) && !kinds[i + 1].includes(kind))) continue;
    hidden[i] = hidden[i + 1] = true;
  }
  // Unbroken text right below a hidden row may be more of the same secret.
  for (let i = 1; i < lines.length; i++) {
    if (hidden[i - 1] && TOKEN_REST_RE.test(lines[i].trim())) hidden[i] = true;
  }
  return hidden;
}

// The capture as the chat shows it: blank rows above and below dropped, rules
// shortened, and any row that looks like it holds a secret left out. Marks
// that change the direction of text are removed, as in a prompt's card: the
// chat must not show the rows in another order than the terminal does.
export function screenTextForChat(rows) {
  const lines = (rows || []).map((r) => stripPromptBidi(r).trimEnd());
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const hidden = secretRows(lines);
  return lines.map((line, i) => {
    if (hidden[i]) return HIDDEN_ROW;
    const rule = line.match(RULE_ROW_RE);
    return rule ? rule[1] + rule[2].repeat(RULE_WIDTH) : line;
  }).join('\n');
}

// The capture in a code block, whose fence is longer than any run of
// backticks on the screen.
export function screenBlock(rows) {
  const text = screenTextForChat(rows);
  if (!text) return '(the terminal is blank)';
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}text\n${text}\n${fence}`;
}
