// The Submit button on a question that takes several answers. The bytes in
// fixtures/submit-row.json are what Claude Code 2.1.358 drew for each arrow key
// in such a question: three options, the free-text row, then the Submit row.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InteractiveSession } from '../lib/interactive-session.js';
import { cancelInteractivePrompt, promptButtons, promptResponseForButton, resolveInteractivePromptChoice, INCOMPLETE_PROMPT_NOTICE } from '../lib/prompt-buttons.js';
import { promptCardQuestion, SEVERAL_ANSWERS_NOTE } from '../lib/button-card-text.js';
import { parseOptionReply } from '../lib/prompt-reply.js';
import { sendPromptPick, sendPromptSubmit } from '../lib/prompt-answer-delivery.js';
import { isEmptyTextRow, isTick, tickedAnswer, tickNotice } from '../lib/several-answers.js';
import { compactScreenText } from '../lib/prompt-detector.js';
import { cursorOnSubmitRow, onlyMenuRows } from '../lib/submit-row.js';

const real = JSON.parse(readFileSync(new URL('./fixtures/submit-row.json', import.meta.url), 'utf8'));
const DOWN = '\x1b[B';
const UP = '\x1b[A';
const SUBMIT_KEYS = [DOWN, DOWN, DOWN, DOWN, '\r'];
const LABELS = ['[ ] SQLite', '[ ] Postgres', '[ ] MySQL', '[ ] Type something else'];
const MENU = `Which database should the tests use?\r\n❯ 1. ${LABELS[0]}\r\n  2. ${LABELS[1]}\r\n  3. ${LABELS[2]}\r\n  4. ${LABELS[3]}\r\n     Submit\r\n`;

// A terminal that answers the arrow keys as the real Claude did. Row 5 is the
// Submit row, which the cursor does not move past.
function makeTerminal() {
  const writes = [];
  const tail = new EventEmitter();
  tail.stop = () => Promise.resolve();
  let feed;
  const claude = { row: 1, rows: 5, takesEnter: true, typedAnswer: false, after: {} };
  const pty = {
    cols: 120, rows: 40,
    resize: vi.fn((cols) => { if (cols === 120) setTimeout(() => feed('● Answered\r\n'), 10); }),
    onData(cb) { feed = cb; }, onExit() {},
    write(d) {
      writes.push(d);
      let drawn = null;
      const { row, typedAnswer } = claude;
      if (d === DOWN && row < claude.rows) {
        drawn = row === 4 && typedAnswer ? real.downFromTypedAnswer : real.downFromRow[row];
        claude.row += 1;
      } else if (d === UP) {
        const upToTextRow = typedAnswer ? real.upToTypedAnswer : real.upFromSubmit;
        const upFromTextRow = typedAnswer ? real.upFromTypedAnswer : real.upFromTextRow;
        drawn = row === 5 ? upToTextRow : upFromTextRow;
        claude.row -= 1;
      } else if (d === '\r' && claude.takesEnter) drawn = '\x1b[2K● Answered';
      if (drawn) setTimeout(() => feed(drawn), 10);
      const then = claude.after[writes.length];
      if (then) setTimeout(then, 20);
    },
  };
  const iv = new InteractiveSession({ roomId: 'room', workdir: '/tmp', sessionId: 'session', ptyHandle: pty, tail });
  const events = [];
  for (const name of ['submit-not-pressed', 'answer-not-taken', 'answer-settled']) {
    iv.on(name, (value) => events.push(value === undefined ? name : `${name} ${value}`));
  }
  const draw = (out, settle = 300) => { feed(out); vi.advanceTimersByTime(settle); };
  draw(MENU);
  return { iv, writes, events, draw, pty, claude, prompt: iv.detector.shown };
}

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('the Submit button', () => {
  it('is added to a question that takes several answers, and to no other', () => {
    const { prompt } = makeTerminal();
    const built = promptButtons(prompt);
    expect(built.buttons.map((b) => b.label)).toEqual([...LABELS.slice(0, 3), 'Submit']);
    expect(resolveInteractivePromptChoice(prompt, built.buttons[3].value)).toMatchObject({ submit: true });
    expect(resolveInteractivePromptChoice(prompt, built.buttons[2].value)).toMatchObject({ index: 2, submit: false });
    const single = { ...prompt, options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }] };
    expect(promptButtons(single).buttons.map((b) => b.label)).toEqual(['Yes', 'No']);
  });

  it('is described on the card, and not listed as an option', () => {
    const { prompt } = makeTerminal();
    const described = { ...prompt, options: prompt.options.map((o) => ({ ...o, description: 'A database' })) };
    const text = promptCardQuestion(described, promptButtons(described).buttons);
    expect(text).toContain(SEVERAL_ANSWERS_NOTE);
    expect(SEVERAL_ANSWERS_NOTE).toContain('Tap Submit');
    expect(text).toContain('3. [ ] MySQL: A database');
    expect(text).not.toContain('4.');
  });

  // Ticking Claude's free-text row without typing in it adds no answer.
  it('comes without a button for the free-text row, until that row holds an answer', () => {
    const { prompt } = makeTerminal();
    expect(promptButtons(prompt).buttons.map((b) => b.label)).not.toContain('[ ] Type something else');
    expect(SEVERAL_ANSWERS_NOTE).toContain('type it');
    const typed = { ...prompt, options: [...prompt.options.slice(0, 3), { key: '4', label: '[✔] DuckDB' }] };
    const built = promptButtons(typed);
    expect(built.buttons.map((b) => b.label)).toEqual([...LABELS.slice(0, 3), '[✔] DuckDB', 'Submit']);
    expect(resolveInteractivePromptChoice(typed, built.buttons[3].value)).toMatchObject({ index: 3, submit: false });
    for (const label of ['[✔] Type something faster', '[ ] Type something faster', '[✔] Type something else']) {
      const own = { ...typed, options: [...prompt.options.slice(0, 3), { key: '4', label }] };
      expect(promptButtons(own).buttons.map((b) => b.label)).toContain(label);
    }
  });
});

describe('finding the Submit row', () => {
  it('sees the cursor on it, reading "Submit" or "Next"', () => {
    expect(cursorOnSubmitRow(real.downFromRow[4])).toBe(true);
    expect(cursorOnSubmitRow(real.downToNext)).toBe(true);
    expect(cursorOnSubmitRow('  ❯    Submit\r\n')).toBe(true);
  });

  it.each([
    ['the second option', real.downFromRow[1]],
    ['the free-text row', real.downFromRow[3]],
    ['the free-text row again, coming back up', real.upFromSubmit],
    ['an option that reads "Submit"', '\r\x1b[2C\x1b[38;5;153m❯\x1b[12GSubmit\x1b[39m\r\n'],
    ['the "Submit answers" menu', '❯ 1. Submit answers\r\n  2. Cancel\r\n'],
    ['a row that only starts with the word', '❯\x1b[8GSubmit anyway\r\n'],
    ['a later cursor elsewhere', `${real.downFromRow[4]}\r\n❯ 1. Yes`],
    ['a screen cleared since', `${real.downFromRow[4]}\x1b[2J\x1b[H`],
    ['a row cleared since', `${real.downFromRow[4]}\x1b[3A\r\x1b[2K`],
  ])('does not see it on %s', (_, raw) => {
    expect(cursorOnSubmitRow(raw)).toBe(false);
  });

  it.each(['R', 'G', 'L', 'Esc', 'MIT', 'Sub'])('knows the key hints when an option is called "%s"', (name) => {
    const options = [{ label: '[ ] SQLite' }, { label: `[ ] ${name}` }];
    expect(onlyMenuRows(['❯submit', 'ctrl+gtoeditinvim·esctocancel', name.toLowerCase()], options)).toBe(true);
    expect(onlyMenuRows(['doyouwanttoproceed?'], options)).toBe(false);
  });

  it('knows the editor hint, whichever editor it names, and no other text with that key', () => {
    const options = [{ label: '[ ] SQLite' }, { label: '[ ] Postgres' }];
    for (const row of ['ctrl+gtoeditinvim', 'entercnfirm·ctrl+gtoditinvisualstudiocode·esctocancel']) expect(onlyMenuRows([row], options)).toBe(true);
    for (const row of ['confirmdifferentchoices?ctrl+gtoedit', 'ctrl+gtodelete']) expect(onlyMenuRows([row], options)).toBe(false);
  });

  it.each(['Ctrl+G', 'Esc', 'Submit', '[x] Keep'])('counts no changed box, also on an option called "%s"', (name) => {
    const options = [{ label: '[ ] SQLite' }, { label: `[ ] ${name}` }];
    const row = compactScreenText(`2. [ ] ${name}`);
    expect(onlyMenuRows([row], options)).toBe(true);
    expect(onlyMenuRows([row.replace('[]', '[✔]')], options)).toBe(false);
    expect(onlyMenuRows(['[✔]'], options)).toBe(false);
  });

  it('counts only rows of the menu itself', () => {
    const { prompt, iv, draw } = makeTerminal();
    for (const bytes of [...Object.values(real.downFromRow), real.upFromSubmit]) draw(bytes);
    expect(onlyMenuRows(iv.detector.drawnRowsSince(), prompt.options)).toBe(true);
    for (const other of ['doyouwanttoproceed?', 'whichrunnershouldthetestsuse?', '[]vitest', 'runningtests…']) {
      expect(onlyMenuRows(['❯submit', other], prompt.options)).toBe(false);
    }
  });
});

describe('pressing Submit', () => {
  it('presses no Enter on a screen cleared after the cursor was seen on the row', () => {
    const t = makeTerminal();
    t.claude.after[4] = () => t.draw('\x1b[2J\x1b[H', 0);
    expect(t.iv.pressSubmit()).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(t.writes).not.toContain('\r');
    expect(t.events).toEqual(['submit-not-pressed', 'answer-settled false']);
  });

  it.each([
    ['changes only the title and the cursor', '\x1b]0;title\x07\x1b[?25l'],
    ['draws the same menu again', MENU],
    ['draws the same menu and a notice above it', `${MENU}\r\nRead 1 file\r\n`],
  ])('does not count as submitted when Claude %s after Enter', (_, output) => {
    const t = makeTerminal();
    t.claude.takesEnter = false;
    t.claude.after[5] = () => t.draw(output, 0);
    // Claude draws its whole screen again when the terminal changes size.
    t.pty.resize.mockImplementation((cols) => { if (cols === 120) setTimeout(() => t.draw(MENU, 0), 10); });
    const delivered = vi.fn();
    expect(sendPromptSubmit({ iv: t.iv }, delivered)).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(t.writes).toEqual(SUBMIT_KEYS);
    expect(delivered).not.toHaveBeenCalled();
    expect(t.events).toEqual(['answer-not-taken', 'answer-settled false']);
  });

  it('moves down to the Submit row, presses Enter there and has the screen drawn again', () => {
    const t = makeTerminal();
    expect(t.iv.pressSubmit()).toBe(true);
    vi.advanceTimersByTime(3000);
    expect(t.writes).toEqual(SUBMIT_KEYS);
    expect(t.events).toEqual(['answer-settled true']);
    expect(t.pty.resize).toHaveBeenCalled();
    expect(t.iv.detector.answering).toBe(false);
  });

  it('steps off the row only after the Down keys have had time to draw', () => {
    const t = makeTerminal();
    t.claude.row = 5;
    t.iv.pressSubmit();
    vi.advanceTimersByTime(599);
    expect(t.writes).toEqual([DOWN, DOWN, DOWN, DOWN]);
    vi.advanceTimersByTime(51);
    expect(t.writes).toEqual([DOWN, DOWN, DOWN, DOWN, UP]);
  });

  it('steps off the row and back when the cursor is on it already', () => {
    const t = makeTerminal();
    t.claude.row = 5;
    expect(t.iv.pressSubmit()).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(t.writes).toEqual([DOWN, DOWN, DOWN, DOWN, UP, DOWN, '\r']);
    expect(t.events).toEqual(['answer-settled true']);
  });

  it('does not take the Submit row for reached when the Down keys are drawn only after the step up', () => {
    const t = makeTerminal();
    // Claude is slow: it draws the last Down after 610 ms, and the Up never.
    t.pty.write = (d) => {
      t.writes.push(d);
      if (t.writes.length === 4) setTimeout(() => t.draw(real.downFromRow[4], 0), 610);
    };
    expect(t.iv.pressSubmit()).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(t.writes).toEqual([DOWN, DOWN, DOWN, DOWN, UP]);
    expect(t.events).toEqual(['submit-not-pressed', 'answer-settled false']);
  });

  it('does not step up on a cleared screen', () => {
    const t = makeTerminal();
    t.pty.write = (d) => { t.writes.push(d); if (t.writes.length === 4) t.draw('\x1b[2J\x1b[H', 0); };
    expect(t.iv.pressSubmit()).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(t.writes).toEqual([DOWN, DOWN, DOWN, DOWN]);
    expect(t.events).toEqual(['submit-not-pressed', 'answer-settled false']);
  });

  it('does so below an answer the user typed, where Claude draws only the cursor', () => {
    const t = makeTerminal();
    t.iv.detector.allowRepeat();
    t.draw(MENU.replace(LABELS[3], '[✔] DuckDB').replace('❯ 1.', '  1.').replace('     Submit', '❯    Submit'));
    Object.assign(t.claude, { row: 5, typedAnswer: true });
    expect(t.iv.pressSubmit()).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(t.writes).toEqual([DOWN, DOWN, DOWN, DOWN, UP, DOWN, '\r']);
    expect(t.events).toEqual(['answer-settled true']);
  });

  // The first rows of a permission dialog, before its options are drawn.
  it('steps back down only from the free-text row', () => {
    const t = makeTerminal();
    t.claude.row = 5;
    t.iv.permissionDialogs = true;
    const { write } = t.pty;
    t.pty.write = (d) => {
      if (d !== UP) return write(d);
      t.writes.push(d);
      return t.draw('\x1b[2J\x1b[HBash command\r\n\r\n  rm -rf build\r\n\r\nDo you want to proceed?\r\n', 0);
    };
    expect(t.iv.pressSubmit()).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(t.writes).toEqual([DOWN, DOWN, DOWN, DOWN, UP]);
    expect(t.events).toEqual(['submit-not-pressed', 'answer-settled false']);
  });

  it('presses no Enter when the Submit row cannot be seen', () => {
    const t = makeTerminal();
    t.claude.rows = 4;
    expect(t.iv.pressSubmit()).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(t.writes).not.toContain('\r');
    expect(t.events).toEqual(['submit-not-pressed', 'answer-settled false']);
  });

  it.each([
    ['something else was drawn', (t) => t.draw('\r\nWhich runner should the tests use?\r\n', 0)],
    ['an option was ticked', (t) => t.draw('\r\x1b[7C\x1b[8A[✔]\r\n\r\n', 0)],
    ['an option was ticked and its row drawn again', (t) => t.draw('\r\n  2. [✔] Postgres\r\n  ❯    Submit\r\n', 0)],
    ['a hidden permission dialog went up', (t) => { t.iv.inputGuard = () => true; }],
    ['only the drawing of a permission dialog gives it away', (t) => {
      t.iv.permissionDialogs = true;
      t.iv.detector.permissionDialogJustDrawn = () => true;
    }],
    ['a permission dialog was drawn', (t) => {
      t.iv.permissionDialogs = true;
      t.draw('\r\nDo you want to proceed?\r\n  1. Yes\r\n', 0);
    }],
  ])('presses no Enter when, with the cursor on the row, %s', (_, happen) => {
    const t = makeTerminal();
    t.claude.after[4] = () => happen(t);
    expect(t.iv.pressSubmit()).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(t.writes).toEqual([DOWN, DOWN, DOWN, DOWN]);
    expect(t.events).toEqual(['submit-not-pressed', 'answer-settled false']);
  });

  it('waits for the screen to settle before Enter', () => {
    const t = makeTerminal();
    t.iv.pressSubmit();
    vi.advanceTimersByTime(200);
    expect(t.writes).not.toContain('\r');
  });

  it.each([
    ['a permission dialog is up', (t) => { t.iv.inputGuard = () => true; }],
    ['the screen has moved on', (t) => t.draw('\r\nsomething new')],
    ['the screen is still changing', (t) => t.draw(' ', 0)],
    ['another answer is going in', (t) => { t.iv.detector.answering = true; }],
  ])('types nothing while %s', (_, happen) => {
    const t = makeTerminal();
    happen(t);
    expect(t.iv.pressSubmit()).toBe(false);
    vi.advanceTimersByTime(5000);
    expect(t.writes).toEqual([]);
  });

  it('submits once for two taps', () => {
    const t = makeTerminal();
    expect(t.iv.pressSubmit()).toBe(true);
    expect(t.iv.pressSubmit()).toBe(false);
    vi.advanceTimersByTime(3000);
    expect(t.writes).toEqual(SUBMIT_KEYS);
  });

  it('is cancelled by Esc', () => {
    const t = makeTerminal();
    t.iv.pressSubmit();
    t.iv.sendKeystroke('esc');
    vi.advanceTimersByTime(5000);
    expect(t.writes).not.toContain('\r');
    expect(t.events).toEqual(['answer-settled false']);
  });

  it('says so when Claude draws nothing after Enter', () => {
    const t = makeTerminal();
    t.claude.takesEnter = false;
    t.iv.pressSubmit();
    vi.advanceTimersByTime(5000);
    expect(t.events).toEqual(['answer-not-taken', 'answer-settled false']);
    expect(t.pty.resize).not.toHaveBeenCalled();
  });

  it('counts as submitted before the next question is reported, and not at all when Esc comes first', () => {
    const t = makeTerminal();
    const order = [];
    t.iv.on('answer-settled', (taken) => order.push(`settled ${taken}`));
    t.iv.on('prompt', (p) => order.push(p.question));
    t.pty.resize.mockImplementation((cols) => { if (cols === 120) setTimeout(() => t.draw(MENU.replace('database', 'runner'), 0), 10); });
    t.iv.pressSubmit();
    vi.advanceTimersByTime(5000);
    expect(order).toEqual(['settled true', 'Which runner should the tests use?']);
    const late = makeTerminal();
    late.pty.resize.mockImplementation(() => late.iv.sendKeystroke('esc'));
    late.iv.pressSubmit();
    vi.advanceTimersByTime(5000);
    expect(late.events.filter((e) => e.startsWith('answer-settled'))).toEqual(['answer-settled false']);
  });

  it('does not count as submitted when Claude never draws its screen again', () => {
    const t = makeTerminal();
    t.pty.resize.mockImplementation(() => {});
    t.iv.pressSubmit();
    vi.advanceTimersByTime(5000);
    expect(t.writes).toEqual(SUBMIT_KEYS);
    expect(t.events).toEqual(['answer-not-taken', 'answer-settled false']);
  });

  it('counts as submitted when Claude goes to work and never stops drawing', () => {
    const t = makeTerminal();
    let spinner;
    t.pty.resize.mockImplementation((cols) => { if (cols === 120) spinner = setInterval(() => t.draw('\r✻ Working…', 0), 100); });
    t.iv.pressSubmit();
    vi.advanceTimersByTime(5000);
    clearInterval(spinner);
    expect(t.events).toEqual(['answer-settled true']);
  });

  it('takes no Enter while Claude is still drawing the next menu', () => {
    const t = makeTerminal();
    let blink;
    const asked = [];
    t.iv.on('prompt', (p) => asked.push(p.options.map((o) => o.label)));
    t.pty.resize.mockImplementation((cols) => {
      if (cols !== 120) return;
      t.draw('Ready to submit your answers?\r\n❯ 1. Submit answers\r\n  2. Cancel\r\n', 0);
      blink = setInterval(() => t.draw('\x1b[?25l', 0), 100);
    });
    t.iv.pressSubmit();
    vi.advanceTimersByTime(4000);
    expect(t.iv.detector.menuBeingDrawn).toBe(true);
    expect(t.iv.sendKeystroke('enter')).toBe(false);
    clearInterval(blink);
    vi.advanceTimersByTime(1000);
    expect(asked).toEqual([['Submit answers', 'Cancel']]);
    expect(t.events).toEqual(['answer-settled true']);
    expect(t.writes.filter((w) => w === '\r')).toHaveLength(1);
  });

  it('takes none for as long as that goes on, until Esc or once the menu was read', () => {
    for (const ends of ['read', 'esc']) {
      const t = makeTerminal();
      let blink;
      const asked = [];
      t.iv.on('prompt', (p) => asked.push(p.options[0].label));
      t.pty.resize.mockImplementation((cols) => {
        if (cols !== 120) return;
        t.draw('Ready to submit your answers?\r\n❯ 1. Submit answers\r\n  2. Cancel\r\n', 0);
        blink = setInterval(() => t.draw('\x1b[?25l', 0), 100);
      });
      t.iv.pressSubmit();
      vi.advanceTimersByTime(30000);
      expect(t.events).toEqual(['answer-settled true']);
      expect([asked, t.iv.answerGoingIn, t.iv.menuUnread]).toEqual([[], false, true]);
      expect(t.iv.sendKeystroke('enter')).toBe(false);
      if (ends === 'esc') expect(t.iv.sendKeystroke('esc')).toBe(true);
      clearInterval(blink);
      if (ends === 'read') vi.advanceTimersByTime(1000);
      expect(asked).toEqual(ends === 'read' ? ['Submit answers'] : []);
      expect(t.iv.menuUnread).toBe(false);
      expect(t.iv.sendKeystroke('enter')).toBe(true);
    }
  });

  it('takes none either when that menu is drawn only after the wait has ended', () => {
    const t = makeTerminal();
    t.pty.resize.mockImplementation((cols) => { if (cols === 120) setInterval(() => t.draw('Thinking\r\n', 0), 100); });
    t.iv.pressSubmit();
    vi.advanceTimersByTime(5000);
    expect(t.events).toEqual(['answer-settled true']);
    expect(t.iv.menuUnread).toBe(false);
    t.draw('Ready to submit your answers?\r\n❯ 1. Submit answers\r\n  2. Cancel\r\n', 0);
    expect(t.iv.menuUnread).toBe(true);
    expect(t.iv.sendKeystroke('enter')).toBe(false);
  });

  it('leaves everything blocked after an Esc on that menu, until Claude has closed it', () => {
    const t = makeTerminal();
    const session = { iv: t.iv, pendingInteractivePrompt: null, pendingUnclassifiedPrompt: false };
    const NEXT = 'Ready to submit your answers?\r\n❯ 1. Submit answers\r\n  2. Cancel\r\n';
    let blink;
    t.pty.resize.mockImplementation((cols) => {
      if (cols !== 120) return;
      t.draw(NEXT, 0);
      blink = setInterval(() => t.draw('\x1b[?25l', 0), 100);
    });
    t.iv.pressSubmit();
    vi.advanceTimersByTime(30000);
    expect(t.events).toEqual(['answer-settled true']);
    expect([t.iv.menuUnread, t.iv.detector.promptIncomplete, t.iv.detector.cancelling]).toEqual([true, false, false]);
    expect(cancelInteractivePrompt(session)).toBe(true);
    clearInterval(blink);
    expect([session.pendingUnclassifiedPrompt, t.iv.detector.cancelling]).toEqual([true, true]);
    // The Esc has Claude draw its screen again, and the menu is still on it.
    vi.advanceTimersByTime(1000);
    clearInterval(blink);
    vi.advanceTimersByTime(300);
    expect(session.pendingUnclassifiedPrompt).toBe(true);
    t.draw('\x1b[2J\x1b[H❯ \r\n? for shortcuts');
    expect([session.pendingUnclassifiedPrompt, t.iv.detector.cancelling]).toEqual([false, false]);
  });

  it('counts what Claude draws as soon as the screen has its size back', () => {
    const t = makeTerminal();
    t.pty.resize.mockImplementation((cols) => { if (cols === 120) t.draw('● Answered\r\n', 0); });
    t.iv.pressSubmit();
    vi.advanceTimersByTime(5000);
    expect(t.events).toEqual(['answer-settled true']);
  });

  it('settles as well when Claude ends before the screen has its size back', () => {
    const t = makeTerminal();
    t.pty.resize.mockImplementation(() => { t.iv.alive = false; });
    t.iv.pressSubmit();
    vi.advanceTimersByTime(5000);
    expect(t.pty.resize).toHaveBeenCalledOnce();
    expect(t.events).toEqual(['answer-settled false']);
  });

  it('is not pressed when an option has a cursor in its label', () => {
    for (const label of ['❯    Submit', 'Submit']) {
      const t = makeTerminal();
      t.iv.detector.allowRepeat();
      t.draw(MENU.replace('MySQL', label));
      expect(t.iv.detector.shown.options[2].label).toBe(`[ ] ${label}`.replace(/ +/g, ' '));
      // Claude takes only the first Down.
      t.pty.write = (d) => {
        t.writes.push(d);
        if (t.writes.length === 1) setTimeout(() => t.draw(`\r\x1b[2C\x1b[4A❯\x1b[12G${label}`, 0), 10);
      };
      expect(t.iv.pressSubmit()).toBe(true);
      vi.advanceTimersByTime(5000);
      expect(t.writes).not.toContain('\r');
      expect(t.events).toEqual(['submit-not-pressed', 'answer-settled false']);
    }
  });

  it('counts as delivered only once Enter is in', async () => {
    const t = makeTerminal();
    const session = { iv: t.iv };
    const delivered = vi.fn();
    expect(sendPromptSubmit(session, delivered)).toBe(true);
    const { outcome } = session._pendingPromptAnswerDelivery;
    expect(delivered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(delivered).toHaveBeenCalledOnce();
    await expect(outcome).resolves.toBe(true);
    expect(session._pendingPromptAnswerDelivery).toBeNull();
  });
});

describe('a tap on the Submit button', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const sourceOf = (name) => {
    const start = source.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
    return source.slice(start, source.indexOf('\n}\n', start) + 2);
  };

  function setup() {
    const t = makeTerminal();
    const session = { alive: true, roomId: 'room', iv: t.iv, pendingInteractivePrompt: t.prompt, sendCallback: vi.fn() };
    const context = {
      promptButtons, promptResponseForButton, resolveInteractivePromptChoice, INCOMPLETE_PROMPT_NOTICE, sendPromptSubmit,
      isTick, isEmptyTextRow, tickedAnswer, tickNotice, parseOptionReply, console,
      permissionDialogHidden: () => false, noteEffortConfirmationAnswer: () => false,
      sendPromptPick: vi.fn(sendPromptPick), recordUserAnswer: vi.fn(), joinHeldTurn: vi.fn(),
    };
    vm.createContext(context);
    const notices = [...source.matchAll(/^const \w+_NOTICE = ["'].*;$/gm)].map(([line]) => line);
    vm.runInContext([...notices, ...['promptLeftScreen', 'refusePromptOffScreen', 'journalRoutePromptReply', 'maybeResolveInteractivePrompt'].map(sourceOf)].join('\n'), context);
    const tap = (value) => context.journalRoutePromptReply(session, { choice: value });
    return { ...t, session, context, tap };
  }

  it('submits, and records the answer once it is in', () => {
    const t = setup();
    const { value } = promptButtons(t.prompt).buttons.at(-1);
    expect(t.tap(value)).toBe('Submit');
    expect(t.session.pendingInteractivePrompt).toBeNull();
    expect(t.context.recordUserAnswer).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3000);
    expect(t.writes).toEqual(SUBMIT_KEYS);
    expect(t.context.recordUserAnswer).toHaveBeenCalledWith(t.session, '(nothing picked)');
    expect(t.context.sendPromptPick).not.toHaveBeenCalled();
    // The second of two taps finds no question.
    expect(t.tap(value)).toBeNull();
  });

  it('does nothing from the card of an earlier question', () => {
    const t = setup();
    const { value } = promptButtons(t.prompt).buttons.at(-1);
    // A tick shows the question again, under a new id.
    t.iv.detector.allowRepeat();
    t.draw(MENU.replace('[ ] Postgres', '[✔] Postgres'));
    t.session.pendingInteractivePrompt = t.iv.detector.shown;
    expect(t.iv.detector.shown.id).not.toBe(t.prompt.id);
    expect(t.tap(value)).toBeNull();
    vi.advanceTimersByTime(3000);
    expect(t.writes).toEqual([]);
    expect(t.session.pendingInteractivePrompt).toBe(t.iv.detector.shown);
  });

  it('records what was ticked as the answer', () => {
    const t = setup();
    t.iv.detector.allowRepeat();
    t.draw(MENU.replace('[ ] SQLite', '[✔] SQLite').replace('[ ] MySQL', '[✔] MySQL'));
    t.session.pendingInteractivePrompt = t.iv.detector.shown;
    expect(t.tap(promptButtons(t.iv.detector.shown).buttons.at(-1).value)).toBe('Submit');
    vi.advanceTimersByTime(3000);
    expect(t.context.recordUserAnswer.mock.calls).toEqual([[t.session, 'SQLite, MySQL']]);
  });

  it('is still needed after a tick, which is no answer yet and leaves the question open', () => {
    const tapped = setup();
    expect(tapped.tap(promptButtons(tapped.prompt).buttons[1].value)).toBe('[ ] Postgres');
    const typed = setup();
    expect(typed.context.maybeResolveInteractivePrompt(typed.session, '2')).toBe(true);
    for (const t of [tapped, typed]) {
      vi.advanceTimersByTime(300);
      expect(t.writes).toEqual(['2']);
      expect(t.session._pendingPromptAnswerDelivery).toBeNull();
      expect(t.context.recordUserAnswer).not.toHaveBeenCalled();
      expect(t.session.pendingInteractivePrompt).toBe(t.prompt);
    }
    expect(typed.session.sendCallback.mock.calls).toEqual([['→ Sent to Claude: tick "Postgres". Nothing is submitted yet.']]);
  });

  it('is not replaced by a note typed after the number, which the user is told was not sent', () => {
    const t = setup();
    expect(t.context.maybeResolveInteractivePrompt(t.session, '2 and DuckDB')).toBe(true);
    expect(t.writes).toEqual(['2']);
    expect(t.context.recordUserAnswer).not.toHaveBeenCalled();
    expect(t.session.sendCallback.mock.calls[0][0]).toMatch(/^→ Sent to Claude: tick "Postgres"\. Nothing is submitted yet\. Your note was not sent/);
  });

  it('waits, like another tick or Enter, until Claude has shown the tick', () => {
    const t = setup();
    const { buttons } = promptButtons(t.prompt);
    expect(t.tap(buttons[1].value)).toBe('[ ] Postgres');
    expect(t.iv.answerGoingIn).toBe(true);
    expect(t.tap(buttons[1].value)).toBeNull();
    expect(t.tap(buttons.at(-1).value)).toBeNull();
    expect(t.iv.sendKeystroke('enter')).toBe(false);
    expect(t.context.promptLeftScreen(t.session)).toBe(true);
    expect(t.context.maybeResolveInteractivePrompt(t.session, '2')).toBe('blocked');
    // Nor a command such as /model, which is typed without asking for the question.
    expect(t.iv.sendText('/model opus')).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(t.writes).toEqual(['2']);
    expect(t.session.pendingInteractivePrompt).toBe(t.prompt);
    expect(t.session.sendCallback.mock.calls).toEqual([[expect.stringMatching(/^Your last answer is still going in/)]]);
    // Claude shows the question again, with the tick.
    t.iv.detector.allowRepeat();
    t.draw(MENU.replace('[ ] Postgres', '[✔] Postgres'));
    expect(t.iv.answerGoingIn).toBe(false);
    t.session.pendingInteractivePrompt = t.iv.detector.shown;
    expect(t.tap(promptButtons(t.iv.detector.shown).buttons.at(-1).value)).toBe('Submit');
    vi.advanceTimersByTime(3000);
    expect(t.context.recordUserAnswer.mock.calls).toEqual([[t.session, 'Postgres']]);
  });

  it('waits as well when Claude draws the question again before it takes the tick', () => {
    const t = setup();
    expect(t.tap(promptButtons(t.prompt).buttons[1].value)).toBe('[ ] Postgres');
    t.draw(MENU, 400);
    const { shown } = t.iv.detector;
    expect(shown.id).not.toBe(t.prompt.id);
    t.session.pendingInteractivePrompt = shown;
    expect(t.tap(promptButtons(shown).buttons[1].value)).toBeNull();
    expect(t.writes).toEqual(['2']);
    // Not for long: Claude may never take it.
    vi.advanceTimersByTime(2000);
    expect(t.iv.answerGoingIn).toBe(false);
  });

  it('is open again when Claude does not take a tick', () => {
    const t = setup();
    t.tap(promptButtons(t.prompt).buttons[1].value);
    vi.advanceTimersByTime(3000);
    expect(t.events).toEqual(['answer-not-taken']);
    expect(t.iv.answerGoingIn).toBe(false);
  });

  it('is not offered for the number of the empty free-text row, which cannot be ticked', () => {
    const t = setup();
    expect(t.context.maybeResolveInteractivePrompt(t.session, '4')).toBe('refused');
    expect(t.writes).toEqual([]);
    expect(t.session.sendCallback.mock.calls).toEqual([['Nothing was picked. To add an answer of your own, send it without a number.']]);
    expect(t.session.pendingInteractivePrompt).toBe(t.prompt);
  });

  it('that is not pressed tells the user and shows the question again', () => {
    expect(source).toMatch(/iv\.on\('submit-not-pressed', \(\) => \{\s*iv\.redraw\(\);\s*session\.sendCallback\?\.\(SUBMIT_NOT_PRESSED_NOTICE\);/);
  });
});

// Claude ignores a number while its cursor is on the Submit row.
describe('a tick with the cursor on the Submit row', () => {
  const ON_SUBMIT = MENU.replace('❯ 1.', '  1.').replace('     Submit', '❯    Submit');
  const onSubmit = () => {
    const t = makeTerminal();
    t.iv.detector.allowRepeat();
    t.draw(ON_SUBMIT);
    t.claude.row = 5;
    return t;
  };
  const tick = (t, key = '2') => t.iv.respondToPrompt({ kind: 'numbered', key });

  it('goes in once the cursor is seen on the last option above the free-text row', () => {
    const t = onSubmit();
    const settledAt = [];
    t.iv.on('answer-settled', () => settledAt.push([...t.writes]));
    const delivered = vi.fn();
    expect(sendPromptPick({ iv: t.iv }, { kind: 'numbered', key: '2' }, delivered)).toBe(true);
    expect(t.writes).toEqual([UP, UP]);
    expect(delivered).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(t.writes).toEqual([UP, UP, '2']);
    expect(settledAt).toEqual([[UP, UP, '2']]);
    expect(delivered).toHaveBeenCalledOnce();
    expect(t.iv.answerGoingIn).toBe(true);
    // No Enter follows, and Claude is asked to draw the question again.
    vi.advanceTimersByTime(5000);
    expect(t.writes).toEqual([UP, UP, '2']);
    expect(t.pty.resize).toHaveBeenCalled();
  });

  it('works for the option the cursor is moved to, and for a typed answer', () => {
    for (const key of ['3', '4']) {
      const t = onSubmit();
      expect(tick(t, key)).toBe(true);
      vi.advanceTimersByTime(5000);
      expect(t.writes).toEqual([UP, UP, key]);
    }
  });

  it('goes up one row from the free-text row, where Claude would take the number as text', () => {
    const t = makeTerminal();
    t.iv.detector.allowRepeat();
    t.draw(MENU.replace('❯ 1.', '  1.').replace('  4.', '❯ 4.'));
    t.claude.row = 4;
    expect(tick(t)).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(t.writes).toEqual([UP, '2']);
  });

  // Claude draws only the cursor on the row that holds the typed answer.
  it('passes over an answer the user typed, and types no number on its row', () => {
    for (const stops of [false, true]) {
      const t = makeTerminal();
      t.iv.detector.allowRepeat();
      t.draw(ON_SUBMIT.replace(LABELS[3], '[✔] DuckDB'));
      Object.assign(t.claude, { row: 5, typedAnswer: true });
      const { write } = t.pty;
      if (stops) t.pty.write = (d) => (t.writes.length ? t.writes.push(d) : write(d));
      expect(tick(t)).toBe(true);
      vi.advanceTimersByTime(stops ? 5000 : 1000);
      expect(t.writes).toEqual(stops ? [UP, UP] : [UP, UP, '2']);
      expect(t.events).toEqual(stops ? ['answer-not-taken', 'answer-settled false'] : ['answer-settled true']);
    }
  });

  it('needs no arrow keys while the cursor is on an option', () => {
    const t = makeTerminal();
    expect(tick(t)).toBe(true);
    expect(t.writes).toEqual(['2']);
  });

  it.each([
    ['the cursor stops on the free-text row', (t) => { const { write } = t.pty; t.pty.write = (d) => (t.writes.length ? t.writes.push(d) : write(d)); }],
    ['the cursor does not move', (t) => { t.pty.write = (d) => t.writes.push(d); }],
    ['something else was drawn', (t) => { t.claude.after[2] = () => t.draw('\r\nDo you want to proceed?\r\n', 0); }],
    ['the screen was cleared', (t) => { t.claude.after[2] = () => t.draw('\x1b[2J\x1b[H', 0); }],
    ['a hidden permission dialog went up', (t) => { t.claude.after[2] = () => { t.iv.inputGuard = () => true; }; }],
    ['the user sends Esc', (t) => { t.claude.after[2] = () => t.iv.sendKeystroke('esc'); }],
  ])('types no number when %s', (_, happen) => {
    const t = onSubmit();
    happen(t);
    const delivered = vi.fn();
    expect(sendPromptPick({ iv: t.iv }, { kind: 'numbered', key: '2' }, delivered)).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(t.writes.slice(0, 2)).toEqual([UP, UP]);
    expect(t.writes).not.toContain('2');
    expect(t.events.at(-1)).toBe('answer-settled false');
    expect(delivered).not.toHaveBeenCalled();
    expect(t.iv.answerGoingIn).toBe(false);
  });

  it('sends no key at all once Claude has cleared the screen, until the question is drawn again', () => {
    for (const cleared of ['\x1b[2J\x1b[H', '\x1b[H\x1b[J', '\x1b[2K\x1b[1A\x1b[2K']) {
      const t = onSubmit();
      t.draw(cleared, 400);
      expect(tick(t)).toBe(false);
      expect(t.iv.pressSubmit()).toBe(false);
      vi.advanceTimersByTime(5000);
      expect(t.writes).toEqual([]);
      t.draw(ON_SUBMIT);
      expect(tick(t)).toBe(true);
      expect(t.writes).toEqual([UP, UP]);
    }
  });

  it('still goes in when Claude has changed only the title and the cursor since', () => {
    const t = onSubmit();
    t.draw('\x1b]0;title\x07\x1b[?25l', 400);
    expect(tick(t)).toBe(true);
    expect(t.writes).toEqual([UP, UP]);
  });

  // What Claude Code 2.1.358 drew when the Up keys reached its input box, which
  // brought back an earlier message.
  const EARLIER_MESSAGE = '\x1b[?25l\x1b[2D\x1b[3B\r\x1b[3C\x1b[4A \x1b[38;5;248mHistory 1/1\x1b[39m \r\x1b[2C\x1b[1BReply\x1b[9Gwith\x1b[14GONE\r\r\n\x1b[25C\x1b[3A\x1b[?25h';
  const afterUps = (out) => {
    const t = onSubmit();
    t.pty.write = (d) => { t.writes.push(d); };
    expect(tick(t)).toBe(true);
    expect(t.writes).toEqual([UP, UP]);
    t.draw(out, 200);
    return t;
  };

  it('puts the input box back when the Up keys went in there', () => {
    const t = afterUps(EARLIER_MESSAGE);
    expect(t.writes).toEqual([UP, UP, DOWN, DOWN]);
    expect(t.events).toEqual(['answer-not-taken', 'answer-settled false']);
    vi.advanceTimersByTime(5000);
    expect(t.writes).toEqual([UP, UP, DOWN, DOWN]);
  });

  it('puts it back too when Claude keeps drawing', () => {
    const t = afterUps(EARLIER_MESSAGE.slice(0, 60));
    t.draw(EARLIER_MESSAGE.slice(60), 20);
    for (let i = 0; i < 10; i++) t.draw(`\r\n● ${'working '.repeat(300)}`, 20);
    expect(t.writes).toEqual([UP, UP, DOWN, DOWN]);
  });

  it.each([
    ['another question', '\x1b[2J\x1b[HWhich runner?\r\n❯ 1. Vitest\r\n  2. Jest\r\n'],
    ['nothing', ''],
    ['an answer that has the word', '\r\n● History 1 of the project'],
  ])('sends no Down keys when the screen shows %s after the Up keys', (_name, out) => {
    const t = afterUps(out);
    vi.advanceTimersByTime(5000);
    expect(t.writes).toEqual([UP, UP]);
    expect(t.events).toContain('answer-not-taken');
  });

  it('sends no Down keys into a permission dialog', () => {
    const t = onSubmit();
    t.pty.write = (d) => { t.writes.push(d); };
    expect(tick(t)).toBe(true);
    t.iv.inputGuard = () => true;
    t.draw(EARLIER_MESSAGE, 5000);
    expect(t.writes).toEqual([UP, UP]);
  });

  it('holds back other keys until the number is in', () => {
    const t = onSubmit();
    expect(tick(t)).toBe(true);
    expect(tick(t, '1')).toBe(false);
    expect(t.iv.pressSubmit()).toBe(false);
    expect(t.iv.sendText('DuckDB')).toBe(false);
    expect(t.iv.sendKeystroke('enter')).toBe(false);
    expect(t.writes).toEqual([UP, UP]);
  });
});

describe('an answer typed into a question that takes several', () => {
  const typed = (t) => {
    expect(t.iv.sendText('DuckDB')).toBe(true);
    t.draw('\r[✔] DuckDB\r\n❯    Next');
    vi.advanceTimersByTime(1000);
  };

  it('has the screen drawn again once Enter has submitted it, to show the next question', () => {
    const t = makeTerminal();
    typed(t);
    expect(t.pty.resize).not.toHaveBeenCalled();
    expect(t.iv.sendKeystroke('enter')).toBe(true);
    vi.advanceTimersByTime(3000);
    expect(t.pty.resize).toHaveBeenCalledTimes(2);
    expect(t.iv.detector.answering).toBe(false);
  });

  it('gets no Enter once Claude has cleared the screen, and a message after that does', () => {
    const t = makeTerminal();
    expect(t.iv.sendText('DuckDB')).toBe(true);
    t.draw('\r[✔] DuckDB\x1b[2J\x1b[H', 2000);
    expect(t.writes).not.toContain('\r');
    expect(t.events).toEqual(['answer-not-taken']);
    expect(t.iv.sendText('hello')).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(t.writes.at(-1)).toBe('\r');
    expect(t.events).toEqual(['answer-not-taken']);
  });

  it('is not submitted by an !enter on a screen Claude has cleared since', () => {
    const t = makeTerminal();
    typed(t);
    t.draw('\x1b[2J\x1b[H', 400);
    expect(t.iv.sendKeystroke('enter')).toBe(true);
    expect(t.iv.detector.answering).toBe(false);
    vi.advanceTimersByTime(5000);
    expect(t.events).toEqual([]);
  });

  it("holds a quick !enter back until the text's own Enter is in", () => {
    const t = makeTerminal();
    expect(t.iv.sendText('DuckDB')).toBe(true);
    expect(t.iv.answerGoingIn).toBe(true);
    expect(t.iv.sendKeystroke('enter')).toBe(false);
    expect(t.iv.pressSubmit()).toBe(false);
    vi.advanceTimersByTime(600);
    expect(t.writes.filter((w) => w === '\r')).toHaveLength(1);
    expect(t.iv.answerGoingIn).toBe(false);
    expect(t.iv.sendKeystroke('enter')).toBe(true);
  });

  it('takes no second !enter before the next question is on the screen', () => {
    const t = makeTerminal();
    const asked = [];
    t.iv.on('prompt', (p) => asked.push(p.question));
    t.pty.resize.mockImplementation((cols) => { if (cols === 120) setTimeout(() => t.draw(MENU.replace('database', 'runner'), 0), 10); });
    typed(t);
    expect(t.iv.sendKeystroke('enter')).toBe(true);
    for (let i = 0; i < 100 && !asked.length; i++) {
      vi.advanceTimersByTime(20);
      if (!asked.length) expect([t.iv.sendKeystroke('enter'), t.iv.sendText('more'), t.iv.pressSubmit()]).toEqual([false, false, false]);
    }
    expect(asked).toEqual(['Which runner should the tests use?']);
    expect(t.iv.answerGoingIn).toBe(false);
  });

  // Claude's question is read again, with the typed answer in it, before the user
  // sends the Enter that submits it.
  it('takes no second !enter either once the question was read again with the answer', () => {
    const t = makeTerminal();
    typed(t);
    t.iv.detector.allowRepeat();
    t.draw(MENU.replace(LABELS[3], '[✔] DuckDB').replace('❯ 1.', '  1.').replace('     Submit', '❯    Submit'));
    expect(t.iv.detector.shown.options[3].label).toBe('[✔] DuckDB');
    const enters = () => t.writes.filter((w) => w === '\r').length;
    const before = enters();
    expect(t.iv.sendKeystroke('enter')).toBe(true);
    expect(t.iv.sendKeystroke('enter')).toBe(false);
    vi.advanceTimersByTime(3000);
    expect(enters()).toBe(before + 1);
    expect(t.events).toEqual(['answer-settled true']);
    expect(t.pty.resize).toHaveBeenCalledTimes(2);
  });

  it('gets no Enter after an Esc', () => {
    const t = makeTerminal();
    t.iv.sendText('DuckDB');
    t.iv.sendKeystroke('esc');
    vi.advanceTimersByTime(2000);
    expect(t.writes).not.toContain('\r');
  });

  it('changes nothing for an Enter without such text, or after Esc', () => {
    const t = makeTerminal();
    t.iv.sendKeystroke('enter');
    vi.advanceTimersByTime(3000);
    const cancelled = makeTerminal();
    typed(cancelled);
    cancelled.iv.sendKeystroke('esc');
    cancelled.iv.sendKeystroke('enter');
    vi.advanceTimersByTime(3000);
    for (const { pty } of [t, cancelled]) expect(pty.resize).not.toHaveBeenCalled();
  });
});

describe('a tick', () => {
  const prompt = { kind: 'numbered', options: [{ key: '1', label: '[✔] SQLite' }, { key: '2', label: '[ ] Postgres' }] };

  it('is any pick in such a question, and in no other', () => {
    expect([isTick(prompt, 0), isTick(prompt, 1), isTick(prompt, 2)]).toEqual([true, true, false]);
    const open = { ...prompt, options: [...prompt.options, { key: '3', label: '[ ] Type something else' }] };
    expect([isTick(open, 1), isTick(open, 2)]).toEqual([true, false]);
    expect([isEmptyTextRow(open, 1), isEmptyTextRow(open, 2), isEmptyTextRow(open, 3), isEmptyTextRow(prompt, 1)]).toEqual([false, true, false, false]);
    expect(isTick({ kind: 'numbered', options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }] }, 0)).toBe(false);
  });

  it('is described by what it does', () => {
    expect(tickNotice(prompt, 0)).toBe('→ Sent to Claude: untick "SQLite". Nothing is submitted yet.');
    expect(tickNotice(prompt, 1)).toBe('→ Sent to Claude: tick "Postgres". Nothing is submitted yet.');
  });
});
