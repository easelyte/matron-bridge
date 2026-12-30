import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import pty from 'node-pty';
import { ensureWorkspaceTrusted } from './pre-trust.js';
import { bracketedPaste, keystroke, SUBMIT_DELAY_MS } from './pty-input.js';
import { TranscriptTail } from './transcript-tail.js';
import { PromptDetector, compactScreenText, drawnText, samePrompt } from './prompt-detector.js';
import { looksLikePermissionDialog, screenShowsPermissionQuestion } from './permission-hook-cover.js';
import { takesSeveralAnswers } from './several-answers.js';
import { clearedSinceCursor, cursorOnOption, cursorOnSubmitRow, cursorOnTextRow, onlyMenuRows, onlyQuestionRows, rowsUpToOptions } from './submit-row.js';
import { transcriptPathFor } from './transcript-dir.js';
import { killProcessTree } from './process-kill.js';
import { TerminalScreen } from './terminal-screen.js';
import { ensureSpawnHelperExecutable, resolveNodePtyDir, describeSpawnHelperResult } from './pty-spawn-helper.js';

// Re-exported so existing importers (and tests) can keep pulling it from here.
export { transcriptPathFor };

// How much recent raw PTY output to retain for preamble extraction. The
// spinner/redraw animation emits a lot of escape bytes, so the prose above a
// menu can sit well beyond the detector's 16KB classification buffer; 256KB
// comfortably covers a normal explanation + the animation between it and the
// menu.
const RECENT_OUTPUT_LIMIT = 262144;

// How often, and for how long, an answer that needs Enter waits for Claude to
// draw what its keys did.
const ENTER_CHECK_MS = 50;
const ENTER_WAIT_MS = 2000;
// While an earlier message is in Claude's input box, the line above the box
// says which one: "History 2/5", in a colour of its own.
// eslint-disable-next-line no-control-regex
const EARLIER_MESSAGE_RE = /\x1b\[[0-9;]*mHistory \d+\/\d+\x1b\[/;
// How long after an answer to keep looking for a screen the detector could not
// read. Claude draws the next question within moments of the answer.
const UNREAD_SCREEN_MS = 10000;
// How long the Down keys may draw nothing before the cursor is taken to have
// been on the Submit row already.
const SUBMIT_NUDGE_MS = 600;
// Between keys the user presses by hand (!keys). Sent in one write, Esc and
// the key after it would read as one Alt-key.
const MANUAL_KEY_GAP_MS = 120;
// How long to wait for Claude to stop drawing after them.
const MANUAL_SETTLE_MS = 3000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What Claude drew at its menu cursor last, as compact text without the
// option's own number or letter, or null when it drew no cursor.
function textAtCursor(drawn, option) {
  const at = drawn.lastIndexOf('❯');
  if (at < 0) return null;
  const row = drawn.slice(at + 1);
  const key = String(option.key ?? '').toLowerCase();
  return key && row.startsWith(key) && /[.)]/.test(row.charAt(key.length)) ? row.slice(key.length + 1) : row;
}

function cursorOn(drawn, option) {
  return !!option && textAtCursor(drawn, option) === compactScreenText(option.label);
}

// The same, with the rows below the option drawn too. The cursor may also be on
// another option whose longer label starts with this one's.
function cursorAt(drawn, option, options) {
  const row = option && textAtCursor(drawn, option);
  const label = compactScreenText(option?.label);
  if (!row?.startsWith(label)) return false;
  return !options.map((o) => compactScreenText(o.label))
    .some((other) => other.length > label.length && other.startsWith(label) && row.startsWith(other));
}

// Whether nothing but rows of the prompt's own menu was drawn.
function onlyItsRows(drawn, options) {
  const labels = options.map((o) => compactScreenText(o.label)).sort((a, b) => b.length - a.length);
  return labels.reduce((rest, label) => rest.replaceAll(label, ''), drawn).replace(/❯|\d+[.)]/g, '') === '';
}

export class InteractiveSession extends EventEmitter {
  constructor({ roomId, workdir, sessionId, ptyHandle, tail }) {
    super();
    this.roomId = roomId;
    this.workdir = workdir;
    this.sessionId = sessionId;
    this.pty = ptyHandle;
    this.tail = tail;
    this.alive = true;

    // Recent raw PTY output, kept larger than the detector's classification
    // buffer so the prose claude renders above an AskUserQuestion menu (pushed
    // up by spinner animation) is still present when we extract the preamble.
    this._recent = '';

    // What the terminal shows, for the user to look at (!screen).
    this.screen = new TerminalScreen({ cols: ptyHandle.cols, rows: ptyHandle.rows });
    this.detector = new PromptDetector({ inputBoxOpen: () => this.screen.inputBoxOpen });
    // The last answer typed: 'typing' until its Enter went in, then 'done', or
    // 'withheld' when the screen did not show what it should have.
    this.answerState = 'done';
    this._questionsRead = 0;
    // Told the question read after a Submit; false keeps it from the chat.
    this._afterSubmit = null;
    // What Claude drew since then, or null.
    this._redrawn = null;
    // Whether Claude was still drawing when the wait after a Submit ended.
    this._unreadMenu = false;
    this.detector.on('prompt', p => {
      this._unreadMenu = false;
      if (this._afterSubmit?.(p) === false) return;
      // An Enter would answer this question now, not submit text whose own
      // Enter was held back. A permission dialog that holds input back is
      // none: it is answered on its card, and the text stays where it is. A
      // repaint may leave its question out; one that was read must be its own.
      const dialog = looksLikePermissionDialog(p) && this.inputBlocked()
        && (!p.question || screenShowsPermissionQuestion(p.question));
      if (!dialog) {
        this._withheldAnswerEnd = null;
        this._questionsRead += 1;
      }
      if (!this._isTextField(p)) this.emit('prompt', p);
    });
    this.detector.on('screen-update', s => this.emit('screen-update', s));
    this.detector.on('unclassified-prompt', u => this.emit('unclassified-prompt', u));
    // TEMP DEBUG: dump raw PTY bytes for diagnosing prompt-detector misses.
    // Enable with MATRON_DUMP_PTY=1; writes to a fresh mkdtemp dir under the
    // OS temp dir, e.g. /tmp/iv-pty-XXXXXX/<roomId>.log (the private dir
    // avoids predictable-name clobbering in the shared /tmp).
    if (process.env.MATRON_DUMP_PTY === '1') {
      try {
        const safeRoom = String(roomId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 50);
        const dumpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-pty-'));
        this._dumpPath = path.join(dumpDir, `${safeRoom}.log`);
        fs.writeFileSync(this._dumpPath, `--- iv session ${sessionId} ---\n`);
        console.log(`[iv] PTY dump: ${this._dumpPath}`);
      } catch (_) { /* ignore */ }
    }
    this.pty.onData(data => {
      this._outputAt = Date.now();
      if (this._redrawn !== null) this._redrawn = (this._redrawn + data).slice(-RECENT_OUTPUT_LIMIT);
      this.detector.feed(data);
      this.screen.write(data);
      this._recent += data;
      if (this._recent.length > RECENT_OUTPUT_LIMIT) {
        this._recent = this._recent.slice(-RECENT_OUTPUT_LIMIT);
      }
      if (this._dumpPath) {
        try { fs.appendFileSync(this._dumpPath, data); } catch (_) { /* ignore */ }
      }
      this.emit('pty-data', data);
    });
    this.pty.onExit(({ exitCode }) => {
      this.alive = false;
      this.screen.dispose();
      // Give the tail one more tick to drain anything written just before
      // process exit, then stop it and emit.
      setTimeout(() => {
        this.tail.stop().finally(() => this.emit('exit', exitCode));
      }, 150);
    });
    this.tail.on('event', e => this.emit('event', e));
    this.tail.on('parseError', e => this.emit('parseError', e));
  }

  // Whether nothing may be typed into the screen, because a permission dialog
  // may be up there and Enter would pick its highlighted Yes. `inputGuard`, when
  // set, returns true while the chat hides one that Claude's PermissionRequest
  // hook is asking about (lib/permission-hook-cover.js). A dialog Claude has
  // only just drawn counts too: the hook may not have reported it yet. Esc
  // stays allowed, as it only cancels. `permissionDialogs` is false in sessions
  // that show none (bypassed ones).
  inputBlocked() {
    return this.dialogJustDrawn() || (typeof this.inputGuard === 'function' && this.inputGuard() === true);
  }

  dialogJustDrawn() {
    return this.permissionDialogs === true && this.detector.permissionDialogJustDrawn();
  }

  promptOnScreen(prompt) {
    return this.detector.promptStillShown(prompt);
  }

  // Whether something the user sent into a question that takes several answers
  // is not on the screen yet: a tick, typed text that waits for its Enter, or a
  // Submit whose outcome has not been read. Another key now would undo the tick,
  // go in ahead of that Enter, or answer a question nobody has seen.
  get answerGoingIn() {
    const { _ticked: ticked, detector: { shown } } = this;
    if (this._afterSubmit || (this._typedInto && this._enterTimer)) return true;
    if (!ticked) return false;
    // Claude may draw the question again before it takes the tick.
    const until = ticked.prompt === shown ? ticked.at + UNREAD_SCREEN_MS : ticked.at + ENTER_WAIT_MS;
    return samePrompt(ticked.prompt, shown) && Date.now() < until;
  }

  // Whether what followed a Submit may be a menu that nobody has seen, because
  // Claude has not stopped drawing since. An Enter would answer it.
  get menuUnread() {
    return !!this._unreadMenu && this.detector.menuBeingDrawn;
  }

  // One log line for each answer that was not typed, or not submitted. If
  // something on Claude's screen keeps redrawing while a menu waits, every
  // answer there is refused, and only the log shows why. It never says what was
  // drawn, only how much.
  logRefusedAnswer(what) {
    this._refusals = (this._refusals || 0) + 1;
    const drawn = this.detector.drawnSince().length;
    console.log(`[iv] ${this.roomId}: ${what} (${drawn ? `${drawn} characters drawn since the prompt was read` : 'nothing drawn since the last prompt was read'}; ${this._refusals} in this session)`);
  }

  // Have Claude draw its whole screen again, so the detector reads what is
  // really there and reports a prompt it finds, even one reported before.
  // Claude does that when the terminal changes size. `beforeLast` is called just
  // before the size is put back: the screen drawn after that is the one that stays.
  redraw(beforeLast = null) {
    const { cols, rows } = this.pty;
    if (!this.alive || !(cols > 1) || typeof this.pty.resize !== 'function') return;
    this.detector.allowRepeat();
    this._resize(cols - 1, rows);
    setTimeout(() => {
      if (!this.alive) return;
      beforeLast?.();
      this._resize(cols, rows);
    }, ENTER_CHECK_MS);
  }

  // The emulator wraps rows where the terminal does, so it follows its size.
  _resize(cols, rows) {
    this.pty.resize(cols, rows);
    this.screen.resize(cols, rows);
  }

  // The rows the terminal shows now, or null when they cannot be read.
  captureScreen() {
    return this.screen.rows();
  }

  // Why the user's own keys (`keys`) or text (null) may not go in now:
  // 'permission' while a permission dialog may be up, which is answered on its
  // card (Esc alone is allowed, as it only cancels); 'answering' while an
  // answer of the bridge's is still on its way in; 'withheld' while an
  // answer's text sits in the input box with its Enter held back, which the
  // user's !enter submits and records (Esc alone drops it, as !esc does);
  // '' when they may.
  manualInputRefusal(keys = null) {
    const onlyEsc = Array.isArray(keys) && keys.every((k) => k === 'esc');
    if (!onlyEsc && this.inputBlocked()) return 'permission';
    if (this.detector.answering || this.answerGoingIn || this._enterTimer || this._onAnswerEnd) return 'answering';
    if (!onlyEsc && this._withheldAnswerEnd) return 'withheld';
    return '';
  }

  // What the bridge held about its own last answer no longer applies once the
  // user types into the terminal themselves.
  _handedToUser() {
    this._typedInto = null;
    this._withheldAnswerEnd = null;
    this._ticked = null;
    this._unreadMenu = false;
    this._chosen = null;
  }

  async _untilSettled() {
    const until = Date.now() + MANUAL_SETTLE_MS;
    await sleep(this.detector.idleMs);
    while (this.alive && !this.detector.settled && Date.now() < until) await sleep(ENTER_CHECK_MS);
  }

  // Press keys the user asked for by name (!keys), one after another. Then
  // have Claude draw its screen again and read it afresh: a prompt on it is
  // reported like any other, and an idle screen unblocks the chat.
  // `beforeReread` is called just before that reading starts. Resolves true
  // once the keys are in and the screen has settled, false if none went in.
  async pressKeysManually(keys, { beforeReread = null } = {}) {
    if (!this.alive || this.manualInputRefusal(keys)) return false;
    this._handedToUser();
    for (const key of keys) {
      if (!this.alive) break;
      this.pty.write(keystroke(key));
      await sleep(MANUAL_KEY_GAP_MS);
    }
    await this._untilSettled();
    this.detector.rereadFromScratch();
    beforeReread?.();
    if (this.alive) {
      this.redraw();
      await sleep(ENTER_CHECK_MS * 2);
      await this._untilSettled();
    }
    return true;
  }

  // Type text the user asked for (!type), without Enter.
  async typeManually(text) {
    if (!this.alive || this.manualInputRefusal()) return false;
    this._handedToUser();
    this.pty.write(bracketedPaste(text));
    await this._untilSettled();
    return true;
  }

  // Type a user message into the prompt. Uses bracketed paste then a delayed
  // Enter — sending \r immediately after the paste close sequence is silently
  // dropped by claude's TUI (see Phase 0.4 finding in
  // docs/superpowers/plans/2026-05-14-interactive-mode-migration.md).
  //
  // `onAnswerEnd` marks the text as an answer: it is called once, with 'done'
  // when the Enter went in, 'withheld' when a permission dialog held it back,
  // or 'cancelled' after Esc or the end of the session. After 'withheld' the
  // text is still in Claude's input box: if the user's own Enter then submits
  // it (sendKeystroke with `submitsAnswer`), it is called once more, with
  // 'done'. Esc, other text, another Enter, a new question or an answer to
  // one ends that.
  sendText(text, onAnswerEnd = null) {
    // Not into a menu whose answer still waits for its Enter, either, nor
    // behind an answer's text: one Enter would submit both.
    if (!this.alive || this.inputBlocked() || this.detector.answering || this._onAnswerEnd || this.answerGoingIn) return false;
    this._withheldAnswerEnd = null;
    // Claude puts it in the free-text row of a question that takes several
    // answers. The Enter below only moves on to Submit; the next one submits.
    const { shown } = this.detector;
    const intoQuestion = takesSeveralAnswers(shown) && this.promptOnScreen(shown);
    if (intoQuestion) this._typedInto = shown;
    this.pty.write(bracketedPaste(text));
    // Cancel any prior pending Enter so back-to-back sendText calls
    // (e.g. queue flushes that don't consolidate) don't fire two Enters
    // and submit garbled or empty input on top of the latest paste.
    if (this._enterTimer) clearTimeout(this._enterTimer);
    this._onAnswerEnd = onAnswerEnd;
    const { _questionsRead: questionsRead } = this;
    this._enterTimer = setTimeout(() => {
      this._enterTimer = null;
      const cleared = !!(onAnswerEnd || intoQuestion) && this.detector.clearedSinceDrawn;
      const state = !this.alive ? 'cancelled' : this.inputBlocked() || cleared ? 'withheld' : 'done';
      if (state === 'withheld' && !this.inputBlocked()) {
        // The question this text answers is gone from the screen.
        this._typedInto = null;
        this.logRefusedAnswer('Enter withheld');
        this.emit('answer-not-taken');
      } else if (state === 'withheld') {
        // Not if a question was read since the text went in.
        if (questionsRead === this._questionsRead) this._withheldAnswerEnd = onAnswerEnd;
        this.emit('enter-withheld');
      } else if (state === 'done') this.pty.write(keystroke('enter'));
      this._endAnswerText(state);
    }, SUBMIT_DELAY_MS);
    return true;
  }

  // A question the chat is about to show is Claude's own, not a permission
  // dialog on its card: Enter would answer it.
  dropWithheldAnswer() {
    this._withheldAnswerEnd = null;
  }

  _endAnswerText(state) {
    const { _onAnswerEnd: ended } = this;
    this._onAnswerEnd = null;
    ended?.(state);
  }

  // `submitsAnswer`: this Enter is the user's, for an answer's text whose own
  // Enter was held back.
  sendKeystroke(name, { submitsAnswer = false } = {}) {
    if (!this.alive) return false;
    if (name !== 'esc' && (this.inputBlocked() || this.detector.answering || this.answerGoingIn)) return false;
    if (name === 'enter' && this.menuUnread) return false;
    // With a question on the screen, Enter answers that and submits no text.
    // So does one that is being drawn and not read yet. Claude's spinner,
    // which redraws all the while Claude works, is none.
    const questionOpen = this.detector.menuBeingDrawn || this.promptOnScreen(this.detector.shown);
    const { _typedInto: typedInto, _withheldAnswerEnd: withheld } = this;
    if (name === 'esc') {
      // Nor does typed text get its Enter after it.
      if (typedInto) clearTimeout(this._enterTimer);
      if (typedInto) this._enterTimer = null;
      this._ticked = null;
      this._unreadMenu = false;
    }
    if (name === 'enter' || name === 'esc') this._typedInto = null;
    this._withheldAnswerEnd = null;
    const { outputSince: earlier, shown, clearedSinceDrawn: cleared } = this.detector;
    // It submits a question the user typed an answer into, also once that has
    // been read again with the answer in it and the cursor on its Submit row.
    const submits = name === 'enter' && takesSeveralAnswers(shown) && !cleared && (typedInto === shown
      || (this.promptOnScreen(shown) && rowsUpToOptions(this.detector.shownCursor, shown.options) === 2));
    this.pty.write(keystroke(name));
    if (name === 'enter' && submitsAnswer && !questionOpen && !cleared) withheld?.('done');
    if (submits) {
      this._chosen = { prompt: shown, option: null };
      this.detector.answering = true;
      this._readScreenAfterSubmit(this._chosen, earlier);
    }
    // Nobody has seen yet whether Claude took the Submit: it does not count.
    if (name === 'esc' && this._afterSubmit) {
      this._afterSubmit = null;
      this._redrawn = null;
      this.answerState = 'cancelled';
      this.emit('answer-settled', false);
    }
    // Esc also cancels an answer that still waits to press its Enter.
    if (name === 'esc' && this._chosen) {
      this._chosen = null;
      this.answerState = 'cancelled';
      // What its keys drew so far is no part of the next screen.
      if (this.detector.answering) {
        this.detector.allowRepeat();
        this.detector.answering = false;
        this.emit('answer-settled', false);
      }
    }
    // The same for an answer's text.
    if (name === 'esc' && this._onAnswerEnd) {
      clearTimeout(this._enterTimer);
      this._enterTimer = null;
      this._endAnswerText('cancelled');
    }
    return true;
  }

  // Recent raw PTY output (up to RECENT_OUTPUT_LIMIT), for preamble extraction.
  recentOutput() {
    return this._recent;
  }

  // Send a response to a previously-detected interactive prompt. `kind` is
  // the prompt kind from the detector (yes-no, numbered, lettered, arrow-
  // menu); `key` is the option key (or index for arrow menus). Types nothing
  // and returns false once the screen has moved on from that prompt.
  //
  // resetDetector (default true) clears the detector's dedup so the SAME prompt
  // can fire again later. Pass false when answering a best-effort
  // `unclassified-prompt`: resetting would clear lastUnclassifiedSig and let the
  // still-visible screen immediately re-emit, duplicating the warning right
  // after a valid answer.
  respondToPrompt({ kind, key }, { resetDetector = true } = {}) {
    const prompt = this.detector.shown;
    if (!this.alive || this.inputBlocked() || this.detector.answering || this.answerGoingIn) return false;
    if (!this.promptOnScreen(prompt)) {
      this.logRefusedAnswer('answer refused');
      return false;
    }
    this._withheldAnswerEnd = null;
    this._chosen = { prompt, option: prompt.options[kind === 'arrow-menu' ? parseInt(key, 10) : prompt.options.findIndex((o) => o.key === String(key))] };
    const answered = () => { if (resetDetector) this.detector.reset(); };
    // Claude takes a digit as the whole answer, with no Enter. An Enter after
    // it would answer whatever Claude shows next, such as a second question.
    if (kind === 'numbered' && /^\d$/.test(String(key))) {
      const { _chosen: chosen } = this;
      const freeText = chosen.option === prompt.options[prompt.freeTextIdx];
      let until, entered = false;
      const look = () => {
        if (!this.alive || this._chosen !== chosen || this.detector.shown !== prompt) return;
        if (!this.detector.settled) {
          if (Date.now() < until) setTimeout(look, this.detector.idleMs);
          else if (!freeText && !entered && cursorAt(this.detector.drawnSince(), chosen.option, prompt.options)) this.logRefusedAnswer('no Enter sent, the menu kept drawing');
          return;
        }
        // Only the cursor moved to the option: this menu wants an Enter as
        // well. (Moving there is all a free-text option needs.)
        const onlyMoved = !freeText && !this.detector.clearedSinceDrawn && cursorOn(this.detector.drawnSince(), chosen.option);
        if (onlyMoved) this._wantsEnter = prompt;
        if (onlyMoved && !entered && !this.inputBlocked() && onlyItsRows(this.detector.drawnSince(), prompt.options)) {
          this.pty.write(keystroke('enter'));
          watch(true);
          return;
        }
        // Still so, or nothing drawn at all: not taken. Otherwise Claude has
        // stopped on something the detector could not read, such as the next
        // question, of which Claude draws only what differs.
        if (onlyMoved || this.promptOnScreen(prompt)) {
          this._ticked = null;
          this.answerState = 'withheld';
          this.emit('answer-not-taken');
        } else {
          this.redraw();
        }
      };
      const watch = (withEnter) => {
        entered = withEnter;
        until = Date.now() + UNREAD_SCREEN_MS;
        setTimeout(look, ENTER_WAIT_MS);
      };
      // On such a menu, with the cursor on the option already, the digit would
      // change nothing: Enter alone.
      if (!freeText && samePrompt(prompt, this._wantsEnter) && cursorAt(this.detector.shownCursor, chosen.option, prompt.options)) {
        this._enterOnceDrawn((drawn) => drawn === '', () => { answered(); watch(true); });
        return true;
      }
      const several = takesSeveralAnswers(prompt);
      const typeDigit = () => {
        this.pty.write(keystroke(String(key)));
        if (several) this._ticked = { prompt, at: Date.now() };
        answered();
        this.answerState = 'done';
        watch(false);
      };
      // With the cursor on the Submit row Claude ignores a digit. On the row
      // above, its free-text row, the digit would be typed as text. So go up to
      // the option above that, and type it once the cursor is seen there.
      const rowsUp = several ? rowsUpToOptions(this.detector.shownCursor, prompt.options) : 0;
      if (rowsUp) {
        for (let i = 0; i < rowsUp; i++) this.pty.write(keystroke('up'));
        const onLastOption = () => {
          const rows = this.detector.drawnRowsSince();
          return cursorOnOption(rows, prompt.options.at(-2)) && this._onlyMenuDrawn(prompt);
        };
        // The question may be gone, and the Up keys may have gone into Claude's
        // input box. As many Down keys bring back what was in it.
        const putBack = () => {
          if (!EARLIER_MESSAGE_RE.test(this.detector.outputSince)) return false;
          for (let i = 0; i < rowsUp; i++) this.pty.write(keystroke('down'));
          return true;
        };
        this._onceDrawn(onLastOption, typeDigit, 'number not typed', putBack);
        return true;
      }
      typeDigit();
      return true;
    }
    if (kind === 'yes-no' || kind === 'lettered') {
      const typed = String(key);
      this.pty.write(keystroke(typed));
      const { option } = this._chosen;
      this._enterOnceDrawn((drawn) => drawn === '' || drawn === typed.toLowerCase() || cursorOn(drawn, option), answered);
      return true;
    }
    // Arrow menus, and options from 10 up, whose first digit alone would pick
    // another option: move down to the option, then Enter.
    if (kind === 'numbered' || kind === 'arrow-menu') {
      const idx = kind === 'numbered' ? prompt.options.findIndex((o) => o.key === String(key)) : parseInt(key, 10);
      if (!(idx >= 0 && idx < prompt.options.length)) return false;
      // The cursor starts on the topmost option of an arrow menu: the detector
      // starts reading there. A numbered menu's may start lower, which is why
      // Enter waits until the cursor is seen on the option itself.
      for (let i = 0; i < idx; i++) this.pty.write(keystroke('down'));
      const onOption = (drawn) => (idx === 0 ? drawn === '' : cursorOn(drawn, prompt.options[idx]));
      this._enterOnceDrawn(onOption, answered);
      return true;
    }
    return false;
  }

  // Whether nothing but the menu's own rows was drawn since the prompt was read,
  // and it was not cleared after its cursor was drawn. Never when an option's
  // label has a cursor in it, which could be taken for the menu's.
  _onlyMenuDrawn(prompt) {
    const { detector } = this;
    return !prompt.options.some((o) => o.label.includes('❯'))
      && !clearedSinceCursor(detector.outputSince) && onlyMenuRows(detector.drawnRowsSince(), prompt.options);
  }

  // Submit a question that takes several answers: move the cursor down to the
  // row below the options, and press Enter once it is seen there with nothing
  // but the menu's own rows drawn. Returns false, typing nothing, on the same
  // terms as respondToPrompt. When the Enter is not pressed,
  // 'submit-not-pressed' says so.
  pressSubmit() {
    const { detector } = this;
    const prompt = detector.shown;
    if (!this.alive || this.inputBlocked() || detector.answering || this.answerGoingIn) return false;
    if (!this.promptOnScreen(prompt)) {
      this.logRefusedAnswer('answer refused');
      return false;
    }
    const chosen = { prompt, option: null };
    this._chosen = chosen;
    this.answerState = 'typing';
    detector.answering = true;
    // One Down per option reaches the row from anywhere; it goes no further.
    for (let i = 0; i < prompt.options.length; i++) this.pty.write(keystroke('down'));
    const typedAt = Date.now();
    let nudge = null;
    const look = () => {
      if (this._chosen !== chosen) return;
      const settled = this.alive && detector.settled;
      // Once stepped off the row, a cursor seen on it was drawn before that.
      const ready = settled && nudge !== 'up' && !this.inputBlocked() && cursorOnSubmitRow(detector.outputSince) && this._onlyMenuDrawn(prompt);
      if (!ready && this.alive && Date.now() - typedAt < ENTER_WAIT_MS) {
        // A cursor that was on the row already draws nothing: step off it and
        // back, so that it is drawn there.
        if (settled && !this.inputBlocked()) {
          if (!nudge && Date.now() - typedAt >= SUBMIT_NUDGE_MS && detector.drawnSince() === ''
            && !clearedSinceCursor(detector.outputSince)) {
            nudge = 'up';
            this.pty.write(keystroke('up'));
          } else if (nudge === 'up' && cursorOnTextRow(detector.drawnRowsSince(), prompt.options)
            && this._onlyMenuDrawn(prompt)) {
            nudge = 'down';
            this.pty.write(keystroke('down'));
          }
        }
        setTimeout(look, ENTER_CHECK_MS);
        return;
      }
      if (ready) {
        const earlier = detector.outputSince;
        this.pty.write(keystroke('enter'));
        this._readScreenAfterSubmit(chosen, earlier);
        return;
      }
      detector.answering = false;
      this.answerState = 'withheld';
      if (this.alive) {
        this.logRefusedAnswer('Submit not pressed');
        this.emit('submit-not-pressed');
      }
      this.emit('answer-settled', false);
    };
    setTimeout(look, ENTER_CHECK_MS);
    return true;
  }

  // After the Enter on the Submit row. What Claude shows next, such as the next
  // question, it draws only where it differs, which reads as a garbled prompt:
  // hold the detector back until Claude has drawn, then have it draw the whole
  // screen again. If it drew nothing but rows of the same question, or shows that
  // question again, the Enter was not taken. `earlier` is the detector's output
  // from before the Enter.
  _readScreenAfterSubmit(chosen, earlier) {
    const enteredAt = Date.now();
    const look = () => {
      if (this._chosen !== chosen) return;
      const { detector } = this;
      const drawn = !onlyQuestionRows(detector.drawnRowsSince(earlier), chosen.prompt);
      // A working Claude never stops drawing, so do not wait for that for long.
      if (this.alive && (!drawn || !detector.settled) && Date.now() - enteredAt < ENTER_WAIT_MS) {
        setTimeout(look, ENTER_CHECK_MS);
        return;
      }
      detector.answering = false;
      const settle = (taken) => {
        this._afterSubmit = null;
        this._redrawn = null;
        this.answerState = taken ? 'done' : 'withheld';
        if (!taken && this.alive) this.emit('answer-not-taken');
        this.emit('answer-settled', taken);
        return taken;
      };
      if (!drawn || !this.alive) {
        settle(drawn);
        return;
      }
      detector.reset();
      this.redraw(() => { if (this._afterSubmit === onPrompt) this._redrawn = ''; });
      const redrawnAt = Date.now();
      const onPrompt = (prompt) => settle(!samePrompt(prompt, chosen.prompt));
      this._afterSubmit = onPrompt;
      const wait = () => {
        if (this._afterSubmit !== onPrompt) return;
        // Nothing else may be typed while Claude still draws what may be a menu.
        const waitMs = detector.menuBeingDrawn ? UNREAD_SCREEN_MS : ENTER_WAIT_MS;
        if (this.alive && !(this._redrawn && detector.settled) && Date.now() - redrawnAt < waitMs) {
          setTimeout(wait, ENTER_CHECK_MS);
          return;
        }
        this._unreadMenu = !detector.settled;
        // No question was read. Claude has gone on if it drew its screen and the
        // question is not in it.
        const screen = drawnText(this._redrawn || '');
        settle(!!screen && !screen.includes(compactScreenText(chosen.prompt.question)));
      };
      setTimeout(wait, ENTER_CHECK_MS);
    };
    setTimeout(look, ENTER_CHECK_MS);
  }

  // Whether text typed now goes into the free-text field of the option last
  // picked: the cursor is seen on that option, or Enter took the option and
  // Claude shows no other question. Claude may have drawn only part of one,
  // which the detector cannot read, so after an Enter this has the screen drawn
  // again, once, and goes by that. Never on a screen cleared since.
  chosenOptionFocused() {
    return this._optionFocused() && !this.detector.clearedSinceDrawn;
  }

  _optionFocused() {
    const { _chosen: chosen, detector } = this;
    if (!chosen?.option) return false;
    const { prompt, option, enteredAt } = chosen;
    if (!enteredAt) return detector.shown === prompt && cursorAt(detector.drawnSince(), option, prompt.options);
    if (!detector.settled || Date.now() - enteredAt < detector.idleMs) return false;
    if (detector.shown !== prompt) return this._isTextField(detector.shown);
    if (!chosen.redrawnAt) {
      chosen.redrawnAt = Date.now();
      this.redraw();
      return false;
    }
    // redraw() changes the size twice: only what follows the second is final.
    return this._outputAt >= chosen.redrawnAt + ENTER_CHECK_MS && !detector.promptIncomplete;
  }

  // Whether this is the menu whose free-text option Enter has just taken, drawn
  // again with the cursor still there. Asked anew, it would start at the top.
  // Never one whose question was read only in part: that one is asked in the
  // chat, and gets no text.
  _isTextField(prompt) {
    const { _chosen: chosen, detector } = this;
    return !!chosen?.awaitsText && !!chosen.enteredAt && samePrompt(prompt, chosen.prompt)
      && !detector.promptIncomplete && cursorAt(detector.shownCursor, chosen.option, chosen.prompt.options);
  }

  // Press Enter once the screen has settled on what the answer's keys should
  // have drawn. Anything else on it, or a clear after it, means Claude has moved
  // on: no Enter then.
  _enterOnceDrawn(expected, answered) {
    const { _chosen: chosen } = this;
    this._onceDrawn(expected, () => {
      this.pty.write(keystroke('enter'));
      chosen.enteredAt = Date.now();
      answered();
    }, 'Enter withheld');
  }

  // The same for any key: `press` types it, `refusal` names it in the log.
  // `missed` returns true once the keys before it are seen to have gone
  // elsewhere, which ends the wait.
  _onceDrawn(expected, press, refusal, missed = () => false) {
    const until = Date.now() + ENTER_WAIT_MS;
    const { detector, _chosen: chosen } = this;
    this.answerState = 'typing';
    detector.answering = true;
    const look = () => {
      if (this._chosen !== chosen) return;
      const ready = this.alive && !this.inputBlocked() && detector.settled && !detector.clearedSinceDrawn && expected(detector.drawnSince());
      if (!ready && this.alive && Date.now() < until && (this.inputBlocked() || !missed())) {
        setTimeout(look, ENTER_CHECK_MS);
        return;
      }
      detector.answering = false;
      this.answerState = ready ? 'done' : 'withheld';
      if (ready) {
        press();
      } else if (this.alive) {
        this.logRefusedAnswer(refusal);
        this.emit('answer-not-taken');
      }
      this.emit('answer-settled', ready);
    };
    setTimeout(look, ENTER_CHECK_MS);
  }

  kill(signal = 'SIGTERM') {
    if (!this.alive) return;
    // Windows: taskkill /T the ConPTY's process tree first (lib/process-kill.js
    // explains the ordering), then pty.kill() releases the handles. POSIX:
    // pty.kill(signal) exactly as before.
    void killProcessTree(this.pty.pid, signal, { kill: (sig) => this.pty.kill(sig) });
  }

  // Force-read any transcript content appended since the last poll. Used by
  // the Stop-hook turn-end handler to close the race between the hook firing
  // and the next scheduled tail poll (the assistant event is guaranteed to
  // have been written before the Stop hook ran, but the tail may not have
  // ticked yet).
  drainTranscript() {
    // Stop-hook callers do not consume asynchronous drain completion. A zero
    // window performs the strict synchronous tick without arming per-turn
    // interval/timeout pairs; drain itself remains non-rejecting.
    this.tail.drain({ windowMs: 0 });
  }

}

// node-pty's macOS spawn-helper can be installed without its execute bit
// (lib/pty-spawn-helper.js). The postinstall script repairs it; this repeats
// the check once per process for checkouts installed some other way. A check
// that finds nothing to fix is a few stat() calls.
let spawnHelperChecked = false;
function repairSpawnHelperOnce() {
  if (spawnHelperChecked) return;
  spawnHelperChecked = true;
  try {
    const result = ensureSpawnHelperExecutable({ ptyDir: resolveNodePtyDir() });
    for (const line of describeSpawnHelperResult(result)) console.warn(`[interactive] ${line}`);
  } catch (error) {
    console.warn(`[interactive] node-pty spawn-helper check failed: ${error?.message || error}`);
  }
}

// Seam for tests: the pty spawn a failed-spawn test replaces.
let spawnPty = (...args) => pty.spawn(...args);
export function setPtySpawnForTests(fn) {
  spawnPty = fn || ((...args) => pty.spawn(...args));
}

export function createInteractiveSession({
  roomId,
  workdir,
  sessionId,
  claudeBin = 'claude',
  claudeArgs = [],
  env = process.env,
  transcriptPath,
  cols = 120,
  rows = 40,
  claudeJsonPath,
}) {
  ensureWorkspaceTrusted(workdir, claudeJsonPath);
  const txPath = transcriptPath || transcriptPathFor(workdir, sessionId);

  repairSpawnHelperOnce();

  const tail = new TranscriptTail(txPath);
  tail.start(); // begin polling before spawn so first events aren't missed

  let ptyHandle;
  try {
    ptyHandle = spawnPty(claudeBin, claudeArgs, {
      name: 'xterm-256color',
      cwd: workdir,
      env: Object.fromEntries(Object.entries(env).filter(([_, v]) => v !== undefined)),
      cols,
      rows,
    });
  } catch (error) {
    // No session will own the tail: stop it, or it polls a transcript forever.
    void tail.stop();
    throw error;
  }

  return new InteractiveSession({ roomId, workdir, sessionId, ptyHandle, tail });
}
