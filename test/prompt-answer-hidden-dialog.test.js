// A permission dialog hidden from the chat owns the terminal: a late answer to
// an OLDER question must not be typed into it, and must not be lost either.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InteractiveSession } from '../lib/interactive-session.js';
import { cancelInteractivePrompt, promptButtons, promptResponseForButton, resolveInteractivePromptChoice, INCOMPLETE_PROMPT_NOTICE } from '../lib/prompt-buttons.js';
import { parseOptionReply } from '../lib/prompt-reply.js';
import { sendDelayedPromptAnswer, sendPromptPick } from '../lib/prompt-answer-delivery.js';
import { joinHeldTurn } from '../lib/turn-cause.js';
import { createWakeHandler } from '../lib/wake-route.js';
import { createRoomDelivery } from '../lib/room-delivery.js';
import { withoutMentions } from '../lib/peer-text.js';
import { isIdleReadyScreen } from '../lib/prompt-detector.js';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function sourceOf(name) {
  const start = source.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
  if (start === -1) throw new Error(`function ${name} not found in index.js`);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}
const notices = source.match(/^const (PERMISSION_(CARD_WAITING|ANSWER_PENDING|JUST_ASKED)|PROMPT_(OFF_SCREEN|SCREEN_CHANGING)|ANSWER_(NOT_TAKEN|GOING_IN)|MESSAGE_NOT_SUBMITTED)_NOTICE = .*$/gm).join('\n');

const numbered = {
  id: 'older', kind: 'numbered', question: 'Which one?', questionComplete: true,
  options: [{ key: '1', label: 'First' }, { key: '2', label: 'Second' }],
};
const arrowMenu = { ...numbered, kind: 'arrow-menu' };
const yesNo = {
  id: 'older', kind: 'yes-no', question: 'Carry on?', questionComplete: true,
  options: [{ key: 'y', label: 'Yes' }, { key: 'n', label: 'No' }],
};
const DOWN = '\x1b[B';
// The same prompts as Claude draws them, and the keys that pick the second
// option. A digit alone is the whole answer; the others need an Enter.
const MENUS = [
  ['numbered', 'Which one?\r\n\x1b[36m❯ 1. First\x1b[39m\r\n  2. Second\r\n', '2', ['2']],
  ['arrow menu', 'Which one?\r\n\x1b[36m❯ First\x1b[39m\r\n  Second\r\n', '2', [DOWN, '\r']],
  ['yes-no', 'Carry on? [y/N] ', 'yes', ['y', '\r']],
];
const rawOf = (kind) => MENUS.find(([k]) => k === kind)[1];

// The text field a free-text option opens once Enter takes it.
const FIELD = '\x1b[2J\x1b[H❯ ';

// A terminal whose Claude reacts to keys the way the real one does: Down moves
// the cursor and redraws the two rows it touches, 'y' is echoed, a digit closes
// the menu. Only what changed is drawn, except after a new terminal size: then
// Claude draws `screen`, its whole screen, if the test gives it one.
function makeTerminal(raw = null) {
  const writes = [];
  const tail = new EventEmitter();
  tail.stop = () => Promise.resolve();
  let feed;
  const claude = { row: 0, reacts: true, screen: null };
  const pty = {
    cols: 120, rows: 40,
    resize: vi.fn((cols) => { if (claude.screen && cols === 120) setTimeout(() => feed(claude.screen), 10); }),
    onData(cb) { feed = cb; }, onExit() {},
    write(d) {
      writes.push(d);
      if (!claude.reacts) return;
      const labels = (iv.detector.shown?.options || []).map((o) => o.label);
      if (d === DOWN) claude.row += 1;
      const { row } = claude;
      const drawn = d === DOWN ? `\r\x1b[2C${labels[row - 1]}\r\x1b[1B\x1b[38;5;153m❯\x1b[4G${labels[row]}\x1b[39m`
        : d === 'y' ? 'y' : !/^\d$/.test(d) ? null
          : /^type/i.test(labels[d - 1]) ? `\r\x1b[2C❯\x1b[8G${labels[d - 1]}` : '\x1b[2K\x1b[1A● Answered';
      if (drawn) setTimeout(() => feed(drawn), 10);
    },
  };
  const iv = new InteractiveSession({ roomId: 'room', workdir: '/tmp', sessionId: 'session', ptyHandle: pty, tail });
  const draw = (out, settle = 300) => { feed(out); vi.advanceTimersByTime(settle); };
  if (raw) draw(raw);
  return { iv, writes, draw, pty, claude };
}

function setup(prompt) {
  const { iv, writes, draw, pty, claude } = makeTerminal(prompt && rawOf({ numbered: 'numbered', 'arrow-menu': 'arrow menu', 'yes-no': 'yes-no' }[prompt.kind]));
  if (prompt) prompt = iv.detector.shown;
  const dialog = { hidden: true, unanswered: 1 };
  iv.inputGuard = () => dialog.hidden;
  const session = { alive: true, roomId: 'room', iv, pendingInteractivePrompt: prompt, sendCallback: vi.fn() };
  const explicit = {
    console: { log() {}, warn() {} },
    promptButtons, promptResponseForButton, resolveInteractivePromptChoice, parseOptionReply, INCOMPLETE_PROMPT_NOTICE, sendPromptPick,
    permissionDialogHidden: () => dialog.hidden,
    permissionRegistry: { pendingFor: () => dialog.unanswered, waitingFor: () => dialog.unanswered },
    dispatchJournalBridgeCommand: async () => false,
    dispatchPlanBuild: async () => false,
    dispatchJournalRescueKeystroke: async () => false,
    effortFlowHoldsInput: () => false,
    noteEffortConfirmationAnswer: () => false,
    sendTextToSession: vi.fn(() => true),
    journalPublishNotice: vi.fn(),
    journalConvoIdFor: () => 'convo',
    journalPublisher: { flushCursor: vi.fn() },
    journalInputConsumer: { queueRelease: { classifyBySeq: () => ({ state: 'unknown' }) } },
  };
  const lifted = ['permissionDialogNotice', 'promptLeftScreen', 'refusePromptOffScreen', 'journalRouteTextToSession', 'maybeResolveInteractivePrompt', 'journalRoutePromptReply', 'journalOnPromptReply']
    .map(sourceOf).join('\n');
  const context = { sentNote: () => null, userSettings: { timeZone: () => null }, ...explicit };
  for (const [, name] of lifted.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await'].includes(name)) continue;
    if (!(name in context) && !(name in globalThis) && !lifted.includes(`function ${name}(`)) context[name] = vi.fn();
  }
  vm.createContext(context);
  vm.runInContext(`${notices}\n${lifted}`, context);
  const told = () => [...session.sendCallback.mock.calls, ...context.journalPublishNotice.mock.calls.map((c) => c.slice(1))]
    .map((c) => String(c[0]));
  return { session, context, writes, dialog, told, draw, pty, claude, prompt };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('an older prompt answered while a hidden permission dialog is up', () => {
  it.each([
    ['numbered', numbered, '2', ['2']],
    ['arrow menu', arrowMenu, '2', [DOWN, '\r']],
    ['yes-no', yesNo, 'yes', ['y', '\r']],
  ])('keeps a typed reply to a %s prompt off the terminal, then accepts it', async (_, prompt, reply, keys) => {
    const h = setup(prompt);
    expect(await h.context.journalRouteTextToSession(h.session, reply)).toBe(false);
    vi.runAllTimers();
    expect(h.writes).toEqual([]);
    expect(h.session.pendingInteractivePrompt).toBe(h.prompt);
    expect(h.context.sendTextToSession).not.toHaveBeenCalled();
    expect(h.told()).toEqual([expect.stringContaining('Answer the card first')]);

    h.dialog.hidden = false;
    await h.context.journalRouteTextToSession(h.session, reply);
    vi.runAllTimers();
    expect(h.writes).toEqual(keys);
    expect(h.session.pendingInteractivePrompt).toBeNull();
  });

  it('neither drops the prompt nor forwards a reply that names no option', async () => {
    const h = setup(yesNo);
    await h.context.journalRouteTextToSession(h.session, 'what does this do?');
    expect(h.session.pendingInteractivePrompt).toBe(h.prompt);
    expect(h.context.sendTextToSession).not.toHaveBeenCalled();
    expect(h.told()).toEqual([expect.stringContaining('Answer the card first')]);
  });

  it('asks for a moment, not for the card, once the card is answered but not collected', async () => {
    const h = setup(numbered);
    h.dialog.unanswered = 0;
    await h.context.journalRouteTextToSession(h.session, '2');
    h.context.journalOnPromptReply(h.session, { choice: promptButtons(h.prompt).buttons[1].value }, { seq: 1, convoId: 'convo' });
    vi.runAllTimers();
    expect(h.writes).toEqual([]);
    expect(h.session.pendingInteractivePrompt).toBe(h.prompt);
    expect(h.told()).toHaveLength(2);
    for (const text of h.told()) {
      expect(text).toContain('Try again in a few seconds');
      expect(text).not.toContain('Answer the card');
    }
  });

  // What an ordinary message meets: with Claude marked busy it waits in the
  // queue as usual, so the guard costs it nothing.
  it('queues an ordinary message while Claude is busy instead of refusing it', async () => {
    const h = setup(null);
    h.session.busy = true;
    Object.assign(h.context, {
      journalSessionCommandCtx: () => ({ sendReply: h.session.sendCallback }),
      tagCauses: (entry) => entry, markJournalOrigin: (entry) => entry,
      formatQueueSummary() {}, flushQueue() {}, clearQueueNotifications() {}, emitRelease() {}, QUEUE_EDIT_HOLD_MS: 0, AGENT_CODEX: 'codex',
    });
    await h.context.journalRouteTextToSession(h.session, 'and then run the tests');
    expect(h.context.sendTextToSession).not.toHaveBeenCalled();
    expect(h.told()).toEqual([]);
    expect(h.session.queuedMessages).toEqual([[{ type: 'text', text: 'and then run the tests' }]]);
  });

  it('still lets !esc through to the rescue keystrokes', () => {
    const h = setup(numbered);
    expect(h.context.maybeResolveInteractivePrompt(h.session, '!esc')).toBe(false);
    expect(h.session.pendingInteractivePrompt).toBe(h.prompt);
  });

  it('does not accept a tapped button, then accepts it once the card is answered', () => {
    const h = setup(numbered);
    const tap = { choice: promptButtons(h.prompt).buttons[1].value };
    h.context.journalOnPromptReply(h.session, tap, { seq: 1, convoId: 'convo' });
    vi.runAllTimers();
    expect(h.writes).toEqual([]);
    expect(h.session.pendingInteractivePrompt).toBe(h.prompt);
    expect(h.context.recordUserAnswer).not.toHaveBeenCalled();
    expect(h.context.joinHeldTurn).not.toHaveBeenCalled();
    expect(h.told()).toEqual([expect.stringContaining('Answer the card first')]);

    h.dialog.hidden = false;
    h.context.journalOnPromptReply(h.session, tap, { seq: 2, convoId: 'convo' });
    vi.runAllTimers();
    expect(h.writes).toEqual(['2']);
    expect(h.context.recordUserAnswer).toHaveBeenCalledWith(h.session, 'Second');
  });
});

// Claude's real dialog for a Bash command. The second label is too long for the
// detector to read as an option, so this never becomes a prompt of its own.
const HALF_DRAWN = '\x1b[2J\x1b[HBash command\r\n\r\n  rm -rf build\r\n\r\nDo\x1b[1Cyou\x1b[1Cwant\x1b[1Cto\x1b[1Cproceed?\r\n';
const DIALOG = `${HALF_DRAWN}\x1b[36m❯ 1. Yes\x1b[39m\r\n  2. Yes, and always allow access to /home/someone/projects/a-rather-long-name/build/output from this project\r\n  3. No\r\n`;
const SHORT_DIALOG = `${HALF_DRAWN}\x1b[36m❯ 1. Yes\x1b[39m\r\n  2. No\r\n`;
// The second question of a set, drawn over the first: only what differs.
const NEXT_QUESTION = '\r\x1b[2C\x1b[3A\x1b[38;5;153mVitest\x1b[39m\r\x1b[2C\x1b[1BJest';

// A digit alone picks an option in Claude's menus ("2" may allow more than one
// call), so an answer goes in only while the screen shows the prompt it is for.
describe.each(MENUS)('answering a %s prompt', (kind, raw, reply, keys) => {
  function shown({ gated = true } = {}) {
    const h = setup(null);
    h.dialog.hidden = false;
    h.session.iv.permissionDialogs = gated;
    h.session.iv.detector.on('prompt', (p) => { h.session.pendingInteractivePrompt = p; });
    h.draw(raw);
    expect(h.session.pendingInteractivePrompt?.kind).toBe(kind.replace(' ', '-'));
    return h;
  }
  const ways = [
    ['typed', (h) => h.context.journalRouteTextToSession(h.session, reply)],
    ...(kind === 'yes-no' ? [] : [['tapped', (h) => h.context.journalOnPromptReply(h.session,
      { choice: promptButtons(h.session.pendingInteractivePrompt).buttons[1].value }, { seq: 1, convoId: 'convo' })]]),
  ];

  describe.each(ways)('%s', (_, answer) => {
    it('types it on a quiet, unchanged screen', async () => {
      const h = shown();
      await answer(h);
      vi.advanceTimersByTime(5000);
      expect(h.writes).toEqual(keys);
      expect(h.context.recordUserAnswer).toHaveBeenCalledOnce();
    });

    it.each([['half-drawn', HALF_DRAWN], ['whole', DIALOG], ['only changed cells', NEXT_QUESTION], ['nothing readable yet', '\x1b[2J\x1b[H']])(
      'refuses while something new is being drawn (%s)', async (_name, out) => {
        for (const gated of [true, false]) {
          const h = shown({ gated });
          const asked = h.session.pendingInteractivePrompt;
          h.draw(out, 10);
          // A transcript update resets the detector meanwhile.
          h.session.iv.detector.reset();
          await answer(h);
          vi.advanceTimersByTime(200);
          expect(h.writes).toEqual([]);
          expect(h.context.recordUserAnswer).not.toHaveBeenCalled();
          expect(h.context.sendTextToSession).not.toHaveBeenCalled();
          expect(h.told()).toEqual([expect.stringMatching(/not typed. Try again/)]);
          expect(h.session.pendingInteractivePrompt).toBe(asked);
        }
      });

    it.each([
      ['another question', '\x1b[2J\x1b[HWhich two?\r\n❯ 1. First\r\n  2. Second\r\n'],
      ['other options', '\x1b[2J\x1b[HWhich one?\r\n❯ 1. First\r\n  2. Third\r\n'],
      ['a permission dialog', SHORT_DIALOG],
      ['a permission dialog the detector cannot read', DIALOG],
      ['the next question, drawn as changes only', NEXT_QUESTION],
      ['nothing, because Claude has cleared it', '\x1b[2J\x1b[H'],
    ])('refuses once the screen shows %s', async (_name, out) => {
      const h = shown();
      const older = h.session.pendingInteractivePrompt;
      h.draw(out, 4000);
      h.session.pendingInteractivePrompt = older;
      await answer(h);
      vi.advanceTimersByTime(5000);
      expect(h.writes).toEqual([]);
      expect(h.context.recordUserAnswer).not.toHaveBeenCalled();
      expect(h.context.sendTextToSession).not.toHaveBeenCalled();
      expect(h.told()).toEqual([expect.stringContaining('was not typed')]);
    });
  });

  it('refuses inside respondToPrompt too, whoever calls it', () => {
    const { iv, writes, draw } = makeTerminal(raw);
    const response = { kind: kind.replace(' ', '-'), key: keys[0] === DOWN ? '1' : keys[0] };
    draw(NEXT_QUESTION, 10);
    expect(iv.respondToPrompt(response)).toBe(false);
    vi.runAllTimers();
    expect(iv.respondToPrompt(response)).toBe(false);
    expect(writes).toEqual([]);
  });

  it.each([['a permission dialog', DIALOG], ['one it cannot tell yet', HALF_DRAWN], ['the next question', NEXT_QUESTION]])(
    'presses no Enter when %s is drawn right after the keys', async (_, out) => {
      const h = shown();
      const notTaken = vi.fn();
      h.session.iv.on('answer-not-taken', notTaken);
      await ways[0][1](h);
      vi.advanceTimersByTime(20);
      h.draw(out, 5000);
      expect(h.writes).toEqual([keys[0]]);
      // A digit was the whole answer; the others were left without their Enter.
      expect(notTaken).toHaveBeenCalledTimes(kind === 'numbered' ? 0 : 1);
    });

  it('presses no Enter while something is still being drawn after the keys', async () => {
    const h = shown();
    await ways[0][1](h);
    vi.advanceTimersByTime(20);
    h.draw('\x1b[2J\x1b[H', 100);
    h.draw(DIALOG, 5000);
    expect(h.writes).toEqual([keys[0]]);
  });

  it('presses no Enter when the guard comes up after the keys', async () => {
    const h = shown();
    await ways[0][1](h);
    h.dialog.hidden = true;
    vi.advanceTimersByTime(5000);
    expect(h.writes).toEqual([keys[0]]);
  });

  it('asks again when Claude draws the question again, and then takes the answer', async () => {
    const h = shown();
    const older = h.session.pendingInteractivePrompt;
    h.draw(NEXT_QUESTION);
    await ways[0][1](h);
    expect(h.session.pendingInteractivePrompt).toBeNull();
    // A new terminal size makes Claude draw its whole screen.
    vi.advanceTimersByTime(100);
    expect(h.pty.resize.mock.calls).toEqual([[119, 40], [120, 40]]);
    h.draw(`\x1b[2J\x1b[H${raw}`);
    expect(h.session.pendingInteractivePrompt.id).not.toBe(older.id);
    await ways[0][1](h);
    vi.advanceTimersByTime(5000);
    expect(h.writes).toEqual(keys);
  });

  it('is not put off by a repaint of the same question, or by output that draws nothing', async () => {
    const h = shown();
    h.draw(`\x1b[2J\x1b[H${raw}`);
    h.draw('\x1b]0;◑ Working on it\x07');
    h.draw('\x1b(B\x0f\x1b[?2004h');
    await ways[0][1](h);
    vi.advanceTimersByTime(5000);
    expect(h.writes).toEqual(keys);
  });

  it('is not fooled by its own menu being repainted before the screen moves on', async () => {
    const h = shown();
    h.draw(`\x1b[2J\x1b[H${raw}`);
    h.draw(NEXT_QUESTION);
    await ways[0][1](h);
    expect(h.writes).toEqual([]);

    const same = shown();
    same.draw(`\x1b[2J\x1b[H${raw}\r\n${HALF_DRAWN}`);
    await ways[0][1](same);
    expect(same.writes).toEqual([]);

    // The next question drawn over the repaint before either was read.
    const over = shown();
    const older = over.session.pendingInteractivePrompt;
    over.draw(`\x1b[2J\x1b[H${raw}${NEXT_QUESTION}`, 4000);
    over.session.pendingInteractivePrompt = older;
    await ways[0][1](over);
    expect(over.writes).toEqual([]);
  });
});

describe('answers that need more than one digit, or no Enter', () => {
  const TWELVE = `Pick a model:\r\n${Array.from({ length: 12 }, (_, i) => `${i ? ' ' : '❯'} ${i + 1}. Model ${'ABCDEFGHIJKL'[i]}`).join('\r\n')}\r\n`;

  it('moves down to option 10 instead of typing a 1, which would pick option 1', () => {
    const { iv, writes } = makeTerminal(TWELVE);
    expect(iv.respondToPrompt({ kind: 'numbered', key: '10' })).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(writes).toEqual([...Array(9).fill(DOWN), '\r']);
  });

  it('presses no Enter when the cursor did not end up on the chosen option', () => {
    const { iv, writes, claude } = makeTerminal(TWELVE);
    const notTaken = vi.fn();
    iv.on('answer-not-taken', notTaken);
    claude.row = 1;
    iv.respondToPrompt({ kind: 'numbered', key: '10' });
    vi.advanceTimersByTime(5000);
    expect(writes).toEqual(Array(9).fill(DOWN));
    expect(notTaken).toHaveBeenCalledOnce();
  });

  it('refuses an option the prompt does not have', () => {
    const { iv, writes } = makeTerminal(TWELVE);
    expect(iv.respondToPrompt({ kind: 'numbered', key: '13' })).toBe(false);
    expect(writes).toEqual([]);
  });

  it('picks the first option of an arrow menu with Enter alone', () => {
    const { iv, writes } = makeTerminal(rawOf('arrow menu'));
    iv.respondToPrompt({ kind: 'arrow-menu', key: '0' });
    vi.advanceTimersByTime(5000);
    expect(writes).toEqual(['\r']);
  });

  // A menu where the digit only moves the cursor to its option.
  const MOVED = '\r\x1b[2C \x1b[5GFirst\r\x1b[1B\x1b[38;5;153m❯\x1b[5GSecond\x1b[39m';
  const moving = () => {
    const h = makeTerminal(rawOf('numbered'));
    h.claude.reacts = false;
    h.notTaken = vi.fn();
    h.iv.on('answer-not-taken', h.notTaken);
    h.answer = () => h.iv.respondToPrompt({ kind: 'numbered', key: '2' });
    return h;
  };

  it('presses Enter when the digit only moved the cursor to its option', () => {
    const { iv, writes, draw, pty, notTaken, answer } = moving();
    answer();
    draw(MOVED, 2100);
    expect(writes).toEqual(['2', '\r']);
    draw('\x1b[2K\x1b[1A● Answered', 5000);
    expect(writes).toEqual(['2', '\r']);
    expect(notTaken).not.toHaveBeenCalled();
    expect(iv.answerState).toBe('done');
    expect(pty.resize).toHaveBeenCalled();
  });

  it('presses no Enter when the screen was cleared after the cursor moved', () => {
    const { writes, draw, pty, answer } = moving();
    answer();
    draw(`${MOVED}\x1b[2J\x1b[H`, 9000);
    expect(writes).toEqual(['2']);
    // Claude is asked to draw the question again, if it still has it.
    expect(pty.resize).toHaveBeenCalled();
  });

  it('says so when that Enter did nothing either', () => {
    const { writes, draw, pty, notTaken, answer } = moving();
    answer();
    draw(MOVED, 9000);
    expect(writes).toEqual(['2', '\r']);
    expect(notTaken).toHaveBeenCalledOnce();
    // The notice's handler has Claude draw its screen again (index.js).
    expect(pty.resize).not.toHaveBeenCalled();
  });

  it('presses no such Enter while the guard is up, the screen moves, or anything else was drawn', () => {
    const guarded = moving();
    guarded.answer();
    guarded.iv.inputGuard = () => true;
    guarded.draw(MOVED, 9000);
    expect(guarded.writes).toEqual(['2']);
    expect(guarded.notTaken).toHaveBeenCalledOnce();

    const busy = moving();
    busy.answer();
    busy.draw(MOVED, 100);
    for (let i = 0; i < 120; i++) busy.draw('\x1b[?25l', 100);
    expect(busy.writes).toEqual(['2']);

    const other = moving();
    other.answer();
    other.draw(`Which runner?${MOVED}`, 9000);
    expect(other.writes).toEqual(['2']);
    expect(other.notTaken).toHaveBeenCalledOnce();

    const elsewhere = moving();
    elsewhere.answer();
    elsewhere.draw('\r❯\x1b[5GFirst', 9000);
    expect(elsewhere.writes).toEqual(['2']);
  });

  it('logs it when the menu keeps drawing until it stops looking, and only then', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const [drawn, busy, lines] of [[MOVED, '\x1b[?25l', 1], ['\x1b[2K\x1b[1A● Answered', '\r✻ Working…', 0]]) {
        log.mockClear();
        const h = moving();
        h.answer();
        h.draw(drawn, 100);
        for (let i = 0; i < 120; i++) h.draw(busy, 100);
        expect(h.writes).toEqual(['2']);
        expect(h.notTaken).not.toHaveBeenCalled();
        expect(log.mock.calls.map((c) => c[0])).toEqual(Array(lines).fill(expect.stringContaining('no Enter sent, the menu kept drawing')));
      }
    } finally {
      log.mockRestore();
    }
  });

  it('answers with Enter alone the second time, when the cursor is on the option already', () => {
    const h = moving();
    h.iv.inputGuard = () => h.guard === true;
    h.answer();
    h.guard = true;
    h.draw(MOVED, 3000);
    expect(h.writes).toEqual(['2']);
    h.guard = false;
    h.iv.redraw();
    h.draw('\x1b[2J\x1b[HWhich one?\r\n  1. First\r\n\x1b[36m❯ 2. Second\x1b[39m\r\n');
    expect(h.answer()).toBe(true);
    vi.advanceTimersByTime(500);
    expect(h.writes).toEqual(['2', '\r']);
    // Another option of the same menu still takes its digit first.
    h.iv.redraw();
    h.draw('\x1b[2J\x1b[HWhich one?\r\n  1. First\r\n\x1b[36m❯ 2. Second\x1b[39m\r\n');
    h.iv.respondToPrompt({ kind: 'numbered', key: '1' });
    expect(h.writes).toEqual(['2', '\r', '1']);
  });

  it('types no message into a menu whose answer still waits for its Enter', () => {
    const { iv, writes } = makeTerminal(rawOf('arrow menu'));
    iv.respondToPrompt({ kind: 'arrow-menu', key: '1' });
    expect(iv.sendText('and then run the tests')).toBe(false);
    expect(iv.sendKeystroke('enter')).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(writes).toEqual([DOWN, '\r']);
    expect(iv.sendText('and then run the tests')).toBe(true);
  });

  it('takes one answer at a time', () => {
    const { iv, writes } = makeTerminal(rawOf('arrow menu'));
    // Nothing is drawn for these keys, so the menu still looks unanswered.
    expect(iv.respondToPrompt({ kind: 'arrow-menu', key: '0' })).toBe(true);
    expect(iv.respondToPrompt({ kind: 'arrow-menu', key: '1' })).toBe(false);
    vi.advanceTimersByTime(3000);
    expect(writes).toEqual(['\r']);
  });

  it('does not say so for a free-text option, which the digit only has to reach', () => {
    const { iv, writes } = makeTerminal('Which one?\r\n❯ 1. First\r\n  2. Type something else\r\n');
    const notTaken = vi.fn();
    iv.on('answer-not-taken', notTaken);
    iv.respondToPrompt({ kind: 'numbered', key: '2' });
    vi.advanceTimersByTime(5000);
    expect(writes).toEqual(['2']);
    expect(notTaken).not.toHaveBeenCalled();
  });

  it('nor when the option was taken after its row was highlighted', () => {
    const { iv, draw, claude } = makeTerminal(rawOf('numbered'));
    const notTaken = vi.fn();
    iv.on('answer-not-taken', notTaken);
    claude.reacts = false;
    iv.respondToPrompt({ kind: 'numbered', key: '2' });
    draw('\r\x1b[2C\x1b[1B❯\x1b[4GSecond', 5);
    draw('\x1b[2K\x1b[1A● Answered', 5000);
    expect(notTaken).not.toHaveBeenCalled();
  });

  // Exactly what Claude Code 2.1.355 drew after the keys.
  it.each([
    ["a question, one down", "numbered", "SQLite|Postgres|MySQL|Type something else", 1, "\x1b[2D\x1b[9B\r\x1b[2C\x1b[9A \x1b[8GSQLite\r\x1b[2C\x1b[2B\x1b[38;5;153m❯\x1b[8GPostgres\x1b[39m\r\r\n\r\n\r\n\r\n\r\n\r\n\r\n\x1b[2C\x1b[7A"],
    ["a question, two downs at once", "numbered", "SQLite|Postgres|MySQL|Type something else", 2, "\x1b[2D\x1b[9B\r\x1b[2C\x1b[9A \x1b[8GSQLite\r\x1b[2C\x1b[4B\x1b[38;5;153m❯\x1b[8GMySQL\x1b[39m\r\r\n"],
    ["the trust menu", "arrow-menu", "No, exit|Yes, I trust this repository", 1, "\x1b[1D\x1b[4B\r\x1b[1C\x1b[4A \x1b[4GNo, exit\r\x1b[1C\x1b[1B\x1b[38;5;153m❯\x1b[4GYes, I trust this repository\x1b[39m\r\r\n\r\n\r\n\x1b[1C\x1b[3A"],
    ["the free-text option of a question", "numbered", "SQLite|Postgres|MySQL|Type something else", 3, "\x1b[2D\x1b[9B\r\x1b[2C\x1b[9A \x1b[8GSQLite\r\x1b[2C\x1b[6B\x1b[38;5;153m❯\x1b[8G\x1b[39m\x1b[2mType something else\r\x1b[30C\x1b[2B\x1b[22m\x1b[38;5;248mubmi\x1b[39Gctrl+g\x1b[46Gto edit in Vim · esc to cancel\x1b[39m\r"],
    ["the free-text option of a plan", "numbered", "Yes, and use auto mode|Yes, manually approve edits|Tell Claude what to change", 2, "\x1b[1D\x1b[6B\r\x1b[1C\x1b[6A \x1b[7GYes, and use auto mode\r\x1b[1C\x1b[2B\x1b[38;5;153m❯\x1b[7G\x1b[39m\x1b[2mTell Claude what to change\x1b[22m\r\r\n\r\n\r\n\r\n\x1b[6C\x1b[4A\x1b[?25h"],
  ])('knows the cursor when Claude draws it: %s', (_, kind, labels, picked, drawn) => {
    const options = labels.split('|');
    const menu = options.map((o, i) => `${i ? ' ' : '❯'} ${kind === 'numbered' ? `${i + 1}. ` : ''}${o}`).join('\r\n');
    for (const option of [picked, 0]) {
      const { iv, writes, draw, claude } = makeTerminal(`Which one?\r\n${menu}\r\n`);
      claude.reacts = false;
      iv.respondToPrompt({ kind, key: kind === 'numbered' ? String(option + 1) : String(option) });
      draw(drawn, 1000);
      // After an Enter, only once Claude has drawn everything again.
      if (iv.chosenOptionFocused() !== (option === picked)) {
        claude.screen = FIELD;
        iv.redraw();
        vi.advanceTimersByTime(1000);
      }
      expect(iv.chosenOptionFocused()).toBe(option === picked);
      if (kind === 'arrow-menu') expect(writes).toEqual(option === picked ? [DOWN, '\r'] : []);
    }
  });

  it.each([
    ['yes-no', rawOf('yes-no'), 'y', ['y'], ''],
    ['yes-no, with the letter drawn', rawOf('yes-no'), 'y', ['y'], 'y'],
    ['arrow-menu, on its first option', rawOf('arrow menu'), '0', [], ''],
    ['arrow-menu, on another option', rawOf('arrow menu'), '1', [DOWN], '\r\x1b[1B❯\x1b[4GSecond'],
  ])('presses no Enter on a screen cleared after the answer went in (%s)', (name, raw, key, keys, drawn) => {
    for (const cleared of ['', '\x1b[2J\x1b[H']) {
      const { iv, writes, draw, claude } = makeTerminal(raw);
      claude.reacts = false;
      expect(iv.respondToPrompt({ kind: iv.detector.shown.kind, key })).toBe(true);
      draw(`${drawn}${cleared}`, 5000);
      expect(writes).toEqual(cleared ? keys : [...keys, '\r']);
      expect(iv.answerState).toBe(cleared ? 'withheld' : 'done');
    }
  });

  it('does not take the dialog\'s own No for the end of the question it follows', () => {
    const { iv, writes, draw } = makeTerminal('Which one?\r\n❯ 1. First\r\n  2. No\r\n');
    draw(`\x1b[2J\x1b[HWhich one?\r\n❯ 1. First\r\n  2. No\r\n${DIALOG}`, 4000);
    expect(iv.respondToPrompt({ kind: 'numbered', key: '2' })).toBe(false);
    expect(writes).toEqual([]);
  });

  it('notices a dialog drawn in the same burst as the question itself', () => {
    const { iv, writes } = makeTerminal(`${rawOf('numbered')}${HALF_DRAWN}`);
    expect(iv.detector.shown.question).toBe('Which one?');
    expect(iv.respondToPrompt({ kind: 'numbered', key: '2' })).toBe(false);
    expect(writes).toEqual([]);
  });

  it('does not answer a permission dialog Claude has just drawn, even one it can read', () => {
    const { iv, writes, draw } = makeTerminal();
    iv.permissionDialogs = true;
    draw(SHORT_DIALOG);
    expect(iv.promptOnScreen(iv.detector.shown)).toBe(true);
    expect(iv.respondToPrompt({ kind: 'numbered', key: '1' })).toBe(false);
    expect(writes).toEqual([]);
  });

  const ON_TEXT_ROW = '\r\x1b[1B❯\x1b[4GType something else';
  it.each([
    ['before its text went in', (h) => h.draw(`${ON_TEXT_ROW}\x1b[2J\x1b[H`, 5000), []],
    ['between its text and the Enter, with half an escape code after it', (h) => { h.draw(ON_TEXT_ROW, 400); h.draw('\x1b[2J\x1b[H\x1b[?25', 5000); }, ['\x1b[200~use both\x1b[201~']],
    ['between its text and the Enter', (h) => { h.draw(ON_TEXT_ROW, 400); h.draw('\x1b[2J\x1b[H', 5000); }, ['\x1b[200~use both\x1b[201~']],
  ])('does not count free text as given when the screen was cleared %s', (_, happen, typed) => {
    const h = makeTerminal('Which one?\r\n❯ 1. First\r\n  2. Type something else\r\n');
    h.claude.reacts = false;
    const [onDelivered, onError, notTaken] = [vi.fn(), vi.fn(), vi.fn()];
    h.iv.on('answer-not-taken', notTaken);
    const session = { iv: h.iv };
    sendDelayedPromptAnswer(session, { response: { kind: 'numbered', key: '2' }, text: 'use both', onDelivered, onError });
    happen(h);
    expect(h.writes).toEqual(['2', ...typed]);
    expect(onDelivered).not.toHaveBeenCalled();
    // The user is told once.
    expect(onError.mock.calls.length + notTaken.mock.calls.length).toBe(1);
    expect(session._pendingPromptAnswerDelivery).toBe(null);
    // Nor does a later !enter count it as given.
    h.iv.sendKeystroke('enter', { submitsAnswer: true });
    expect(onDelivered).not.toHaveBeenCalled();
  });

  // Claude may show its input field then, or the same menu with the cursor on
  // the option.
  it.each([['❯ '], ['Which one?\r\n  First\r\n❯ Type something else\r\n']])('types no free text on a screen cleared after Enter took the option (%j)', (field) => {
    const { iv, writes, draw, claude, pty } = makeTerminal('Which one?\r\n❯ First\r\n  Type something else\r\n');
    claude.screen = `\x1b[2J\x1b[H${field}`;
    const { resize } = pty;
    pty.resize = (cols) => { resize(cols); if (cols === 120) setTimeout(() => draw('\x1b[2J\x1b[H', 0), field.length > 2 ? 320 : 20); };
    const [onDelivered, onError] = [vi.fn(), vi.fn()];
    sendDelayedPromptAnswer({ iv }, { response: { kind: 'arrow-menu', key: '1' }, text: 'use both', onDelivered, onError });
    draw('', 9000);
    expect(writes).toEqual([DOWN, '\r']);
    expect(onDelivered).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
  });

  it('does not count free text held back by a permission dialog as given once the screen is cleared', () => {
    for (const cleared of [false, true]) {
      const { iv, writes, draw, claude } = makeTerminal('Which one?\r\n❯ 1. First\r\n  2. Type something else\r\n');
      claude.reacts = false;
      let hidden = false;
      iv.inputGuard = () => hidden;
      const onDelivered = vi.fn();
      sendDelayedPromptAnswer({ iv }, { response: { kind: 'numbered', key: '2' }, text: 'use both', onDelivered });
      draw(ON_TEXT_ROW, 400);
      hidden = true;
      draw(cleared ? '\x1b[2J\x1b[H' : '', 1000);
      hidden = false;
      expect(iv.sendKeystroke('enter', { submitsAnswer: true })).toBe(true);
      expect(writes.at(-1)).toBe('\r');
      expect(onDelivered).toHaveBeenCalledTimes(cleared ? 0 : 1);
    }
  });

  it('types no free text when another question takes the place of the option', () => {
    const { iv, writes, draw, claude } = makeTerminal('Which one?\r\n❯ 1. First\r\n  2. Type something else\r\n');
    claude.reacts = false;
    const [onDelivered, onError] = [vi.fn(), vi.fn()];
    sendDelayedPromptAnswer({ iv }, { response: { kind: 'numbered', key: '2' }, text: 'use both', onDelivered, onError });
    draw(NEXT_QUESTION, 5000);
    expect(writes).toEqual(['2']);
    expect(onDelivered).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
  });

  it('types no free text into a question answered after it', () => {
    const { iv, writes, draw, claude, pty } = makeTerminal('Which one?\r\n❯ 1. First\r\n  2. Type something else\r\n');
    claude.reacts = false;
    const session = { iv };
    const send = (text) => {
      const calls = { onDelivered: vi.fn(), onError: vi.fn() };
      expect(sendDelayedPromptAnswer(session, { response: { kind: 'numbered', key: '2' }, text, ...calls })).toBe(true);
      return calls;
    };
    const first = send('use both');
    draw('\x1b[2J\x1b[HWhich color?\r\n❯ 1. Red\r\n  2. Type a color\r\n', 600);
    expect(iv.detector.shown.question).toBe('Which color?');
    const second = send('green');
    vi.advanceTimersByTime(300);
    expect(first.onError).toHaveBeenCalledOnce();
    // The second question is being answered: it is not to be shown again.
    expect(pty.resize).not.toHaveBeenCalled();
    draw('\r\x1b[2C❯\x1b[8GType a color', 5000);
    expect(writes).toEqual(['2', '2', expect.stringContaining('green'), '\r']);
    expect([first.onDelivered.mock.calls.length, first.onError.mock.calls.length]).toEqual([0, 1]);
    expect([second.onDelivered.mock.calls.length, second.onError.mock.calls.length]).toEqual([1, 0]);
    expect(session._pendingPromptAnswerDelivery).toBeNull();
  });

  it('types free text as soon as the cursor is on the option, however late that is', () => {
    const { iv, writes, draw, claude } = makeTerminal('Which one?\r\n❯ 1. First\r\n  2. Type something else\r\n');
    claude.reacts = false;
    const onDelivered = vi.fn();
    sendDelayedPromptAnswer({ iv }, { response: { kind: 'numbered', key: '2' }, text: 'use both', onDelivered });
    vi.advanceTimersByTime(1000);
    expect(writes).toEqual(['2']);
    draw('\r\x1b[2C❯\x1b[8GType something else', 1500);
    expect(writes).toEqual(['2', expect.stringContaining('use both'), '\r']);
    expect(onDelivered).toHaveBeenCalledOnce();
  });

  it('says so when a menu ignores the digit', () => {
    const { iv, writes, claude } = makeTerminal(rawOf('numbered'));
    const notTaken = vi.fn();
    iv.on('answer-not-taken', notTaken);
    claude.reacts = false;
    expect(iv.respondToPrompt({ kind: 'numbered', key: '2' })).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(writes).toEqual(['2']);
    expect(notTaken).toHaveBeenCalledOnce();
  });

  it('has the next question drawn in full when Claude stops on one it cannot read', () => {
    const { iv, draw, pty } = makeTerminal(rawOf('numbered'));
    const prompts = [];
    iv.on('prompt', (p) => prompts.push(p.question));
    iv.respondToPrompt({ kind: 'numbered', key: '1' });
    vi.advanceTimersByTime(20);
    draw(NEXT_QUESTION, 2100);
    expect(prompts).toEqual([]);
    expect(pty.resize.mock.calls).toEqual([[119, 40], [120, 40]]);
    draw('\x1b[2J\x1b[HWhich runner?\r\n❯ 1. Vitest\r\n  2. Jest\r\n');
    expect(prompts).toEqual(['Which runner?']);
  });

  it('also when that question comes late', () => {
    const { iv, draw, pty } = makeTerminal(rawOf('numbered'));
    iv.respondToPrompt({ kind: 'numbered', key: '1' });
    vi.advanceTimersByTime(1850);
    draw(NEXT_QUESTION, 1000);
    expect(pty.resize).toHaveBeenCalledTimes(2);
  });

  it('leaves the screen alone while Claude works on the answer', () => {
    const { iv, draw, pty } = makeTerminal(rawOf('numbered'));
    iv.respondToPrompt({ kind: 'numbered', key: '1' });
    for (let i = 0; i < 25; i++) draw('\r✻ Working…', 100);
    expect(pty.resize).not.toHaveBeenCalled();
  });

  it('types free text only once the option has had its Enter', () => {
    for (const drawn of [null, NEXT_QUESTION]) {
      const h = makeTerminal('Which one?\r\n❯ First\r\n  Type something else\r\n');
      h.claude.screen = FIELD;
      const [onDelivered, onError] = [vi.fn(), vi.fn()];
      sendDelayedPromptAnswer({ iv: h.iv }, { response: { kind: 'arrow-menu', key: '1' }, text: 'use both', onDelivered, onError });
      vi.advanceTimersByTime(20);
      if (drawn) h.draw(drawn, 20);
      vi.advanceTimersByTime(5000);
      expect(h.writes).toEqual(drawn ? [DOWN] : [DOWN, '\r', expect.stringContaining('use both'), '\r']);
      // 'answer-not-taken' has told the user already when no Enter was sent.
      expect([onDelivered.mock.calls.length, onError.mock.calls.length]).toEqual(drawn ? [0, 0] : [1, 0]);
    }
  });

  const FREE_TEXT = {
    numbered: ['Which one?\r\n❯ 1. First\r\n  2. Type something else\r\n', '2'],
    'arrow-menu': ['Which one?\r\n❯ First\r\n  Type something else\r\n', '1'],
    lettered: ['Which one?\r\n❯ a) First\r\n  b) Type something else\r\n', 'b'],
  };
  // A free-text answer on its way to a menu Claude shows, and what came of it.
  function freeText(kind, { reacts = true, screen = FIELD } = {}) {
    const [raw, key] = FREE_TEXT[kind];
    const h = makeTerminal(raw);
    expect(h.iv.detector.shown.kind).toBe(kind);
    h.claude.reacts = reacts;
    h.claude.screen = screen;
    const [notTaken, onDelivered, onError] = [vi.fn(), vi.fn(), vi.fn()];
    h.iv.on('answer-not-taken', notTaken);
    const session = { iv: h.iv };
    sendDelayedPromptAnswer(session, { response: { kind, key }, text: 'use both', onDelivered, onError });
    return { ...h, session, calls: () => [notTaken, onDelivered, onError].map((f) => f.mock.calls.length) };
  }

  it.each(['numbered', 'arrow-menu'])('tells the user once when a %s menu never reaches the free-text option', async (kind) => {
    const h = freeText(kind, { reacts: false });
    const { outcome } = h.session._pendingPromptAnswerDelivery;
    vi.advanceTimersByTime(15000);
    expect(h.writes).toHaveLength(1);
    expect(h.calls()).toEqual([1, 0, 0]);
    // Left set, it would refuse to switch agents (lib/agent-handoff.js).
    expect(h.session._pendingPromptAnswerDelivery).toBeNull();
    expect(await outcome).toBe(false);
  });

  it('types free text when a lettered option is highlighted, and only then', () => {
    for (const row of ['b) Type something else', 'a) First']) {
      const h = freeText('lettered', { reacts: false });
      h.draw(`\r\x1b[2C❯\x1b[4G${row}`, 5000);
      const reached = row.startsWith('b');
      expect(h.writes).toEqual(reached ? ['b', '\r', expect.stringContaining('use both'), '\r'] : ['b']);
      expect(h.calls()).toEqual(reached ? [0, 1, 0] : [1, 0, 0]);
    }
  });

  it('types no free text once the menu, drawn again with the cursor on the option, was cleared', () => {
    for (const cleared of [false, true]) {
      const h = freeText('lettered', { reacts: false, screen: null });
      h.draw('\r\x1b[2C❯\x1b[4Gb) Type something else', 10);
      while (!h.writes.includes('\r')) vi.advanceTimersByTime(10);
      h.draw('\x1b[2J\x1b[HWhich one?\r\n  a) First\r\n❯ b) Type something else\r\n', 300);
      expect(h.writes).toEqual(['b', '\r']);
      h.draw(cleared ? '\x1b[2J\x1b[H' : '', 5000);
      expect(h.writes).toHaveLength(cleared ? 2 : 4);
      expect(h.calls()).toEqual(cleared ? [0, 0, 1] : [0, 1, 0]);
    }
  });

  it('types free text into the field that Enter opened, but not into another question', () => {
    for (const next of [FIELD, '\x1b[2J\x1b[HWhich runner?\r\n❯ Vitest\r\n  Jest\r\n']) {
      const h = freeText('arrow-menu', { screen: next });
      while (!h.writes.includes('\r')) vi.advanceTimersByTime(10);
      h.draw(next, 5000);
      const opened = next.endsWith('❯ ');
      expect(h.writes).toEqual(opened ? [DOWN, '\r', expect.stringContaining('use both'), '\r'] : [DOWN, '\r']);
      expect(h.calls()).toEqual(opened ? [0, 1, 0] : [0, 0, 1]);
    }
  });

  // Only what differs from the menu before is drawn, so the detector cannot
  // read it. Drawn in full, it can.
  it.each([
    ['a question it can read', '\x1b[2J\x1b[HWhich runner?\r\n❯ Vitest\r\n  Jest\r\n'],
    ['a menu it cannot read', `\x1b[2J\x1b[HWhich runner?\r\n❯ 1. Vitest\r\n  2. ${'Jest, with a very long description '.repeat(4)}\r\n  3. Other\r\n`],
    ['nothing at all', null],
  ])('types no free text into a question drawn only in part after that Enter: drawn again, it is %s', (_, screen) => {
    const h = freeText('arrow-menu', { screen });
    const asked = vi.fn();
    h.iv.on('prompt', asked);
    while (!h.writes.includes('\r')) vi.advanceTimersByTime(10);
    h.draw(NEXT_QUESTION, 8000);
    expect(h.writes).toEqual([DOWN, '\r']);
    expect(h.calls()).toEqual([0, 0, 1]);
    // A question that was read is shown once, not once more for the refusal.
    expect(asked).toHaveBeenCalledTimes(screen?.includes('  Jest') ? 1 : 0);
  });

  it('types free text into the same menu drawn again, if the cursor stayed on the option', () => {
    for (const kind of ['lettered', 'arrow-menu']) {
      for (const stayed of [true, false]) {
        const menu = FREE_TEXT[kind][0];
        const again = `\x1b[2J\x1b[H${stayed ? menu.replace('❯', ' ').replace(/ {2}(?=(b\) )?Type)/, '❯ ') : menu}`;
        const h = freeText(kind, { screen: again, reacts: kind === 'arrow-menu' });
        const asked = vi.fn();
        h.iv.on('prompt', asked);
        if (kind === 'lettered') h.draw('\r\x1b[2C❯\x1b[4Gb) Type something else', 10);
        for (let i = 0; i < 300 && !h.writes.includes('\r'); i++) vi.advanceTimersByTime(10);
        h.draw(again, 8000);
        expect(h.writes.slice(2)).toEqual(stayed ? [expect.stringContaining('use both'), '\r'] : []);
        expect(h.calls()).toEqual(stayed ? [0, 1, 0] : [0, 0, 1]);
        // Taken as the field, it is not asked in the chat again.
        expect(asked.mock.calls.length > 0).toBe(!stayed);
        if (kind !== 'lettered') continue;
        // The next time it is a question like any other.
        h.iv.redraw();
        vi.advanceTimersByTime(1000);
        expect(asked).toHaveBeenCalled();
      }
    }
  });

  it('types no free text into the same menu when its question was drawn only in part', () => {
    const h = freeText('lettered', { reacts: false, screen: null });
    const asked = vi.fn();
    h.iv.on('prompt', asked);
    h.draw('\r\x1b[2C❯\x1b[4Gb) Type something else', 500);
    h.draw('\x1b[2J\x1b[Hhidden context\r\n----\r\nWhich one?\r\n  a) First\r\n❯ b) Type something else\r\n', 5000);
    expect(h.writes).toEqual(['b', '\r']);
    expect(h.calls()).toEqual([0, 0, 1]);
    // The user is shown it, marked as incomplete.
    expect(asked.mock.calls[0]?.[0].questionComplete).toBe(false);
  });

  it('does not take the cursor on an option with a longer name for the one that was picked', () => {
    for (const [cursor, typed] of [['Other project', []], ['Other', [expect.stringContaining('use both'), '\r']]]) {
      const menu = '\x1b[2J\x1b[HWhich one?\r\n  Other project\r\n  Other\r\n'.replace(`  ${cursor}\r`, `❯ ${cursor}\r`);
      const h = makeTerminal('Which one?\r\n❯ Other project\r\n  Other\r\n');
      h.claude.screen = menu;
      sendDelayedPromptAnswer({ iv: h.iv }, { response: { kind: 'arrow-menu', key: '1' }, text: 'use both' });
      for (let i = 0; i < 100 && !h.writes.includes('\r'); i++) vi.advanceTimersByTime(10);
      h.draw(menu, 8000);
      expect(h.writes).toEqual([DOWN, '\r', ...typed]);
    }
  });

  // The text goes in first, its Enter half a second later.
  describe.each(['numbered', 'arrow-menu'])('free text for a %s menu, between the text and its Enter', (kind) => {
    const typed = () => {
      const h = freeText(kind);
      h.withheld = vi.fn();
      h.iv.on('enter-withheld', h.withheld);
      h.outcome = h.session._pendingPromptAnswerDelivery.outcome;
      for (let i = 0; i < 300 && !h.writes.at(-1).includes('use both'); i++) vi.advanceTimersByTime(10);
      expect(h.writes.at(-1)).toContain('use both');
      vi.advanceTimersByTime(400);
      expect(h.calls()).toEqual([0, 0, 0]);
      expect(h.session._pendingPromptAnswerDelivery).toBeTruthy();
      return h;
    };
    const over = async (h, delivered, calls) => {
      expect(h.calls()).toEqual(calls);
      expect(h.session._pendingPromptAnswerDelivery).toBeNull();
      expect(await h.outcome).toBe(delivered);
      // Nothing more is typed, and the next message goes in.
      const typedSoFar = h.writes.length;
      vi.advanceTimersByTime(5000);
      expect(h.writes).toHaveLength(typedSoFar);
      expect(h.calls()).toEqual(calls);
    };

    it('is delivered only with the Enter, and nothing else is typed before that', async () => {
      const h = typed();
      expect(h.iv.sendText('/compact')).toBe(false);
      vi.advanceTimersByTime(100);
      expect(h.writes.at(-1)).toBe('\r');
      await over(h, true, [0, 1, 0]);
      expect(h.iv.sendText('/compact')).toBe(true);
    });

    it('is not delivered when a permission dialog holds the Enter back', async () => {
      const h = typed();
      h.iv.inputGuard = () => true;
      vi.advanceTimersByTime(100);
      expect(h.withheld).toHaveBeenCalledOnce();
      expect(h.writes.at(-1)).toContain('use both');
      await over(h, false, [0, 0, 0]);
      h.iv.inputGuard = null;
      expect(h.iv.sendText('/compact')).toBe(true);
    });

    it('is not delivered when Claude exits', async () => {
      const h = typed();
      h.iv.alive = false;
      vi.advanceTimersByTime(100);
      await over(h, false, [0, 0, 1]);
    });

    it('is not delivered after Esc, which also stops the Enter', async () => {
      const h = typed();
      h.iv.sendKeystroke('esc');
      expect(h.writes.at(-1)).toBe('\x1b');
      await over(h, false, [0, 0, 1]);
      expect(h.iv.sendText('/compact')).toBe(true);
    });
  });

  it('types no free text into another question with its cursor on an option of the same name', () => {
    const h = freeText('lettered', { reacts: false });
    h.draw('\r\x1b[2C❯\x1b[4Gb) Type something else', 500);
    h.draw('\x1b[2J\x1b[HWhich runner?\r\n  a) Vitest\r\n❯ b) Type something else\r\n', 5000);
    expect(h.writes).toEqual(['b', '\r']);
    expect(h.calls()).toEqual([0, 0, 1]);
  });

  it('gives Claude a moment after that Enter, and waits while it still draws', () => {
    const h = freeText('arrow-menu');
    while (!h.writes.includes('\r')) vi.advanceTimersByTime(10);
    vi.advanceTimersByTime(290);
    expect(h.writes).toEqual([DOWN, '\r']);
    for (let i = 0; i < 10; i++) h.draw('\r✻ Opening…', 100);
    expect(h.writes).toEqual([DOWN, '\r']);
    vi.advanceTimersByTime(1500);
    expect(h.writes).toEqual([DOWN, '\r', expect.stringContaining('use both'), '\r']);
  });

  it('has the question drawn again when the text could not go in', () => {
    const h = freeText('arrow-menu', { screen: null });
    while (!h.writes.includes('\r')) vi.advanceTimersByTime(10);
    for (let i = 0; i < 30 && !h.pty.resize.mock.calls.length; i++) h.draw('\r✻ Working…', 100);
    vi.advanceTimersByTime(50);
    expect(h.writes).toEqual([DOWN, '\r']);
    expect(h.calls()).toEqual([0, 0, 1]);
    expect(h.pty.resize.mock.calls).toEqual([[119, 40], [120, 40]]);
    const again = vi.fn();
    h.iv.on('prompt', again);
    h.draw(`\x1b[2J\x1b[H${FREE_TEXT['arrow-menu'][0]}`);
    expect(again).toHaveBeenCalledOnce();
  });

  it('counts that wait from the Enter, however late the screen let it go', () => {
    const h = freeText('arrow-menu');
    for (let i = 0; i < 16; i++) h.draw('\x1b[?25l', 100);
    expect(h.writes).toEqual([DOWN]);
    vi.advanceTimersByTime(5000);
    expect(h.writes).toEqual([DOWN, '\r', expect.stringContaining('use both'), '\r']);
    expect(h.calls()).toEqual([0, 1, 0]);
  });

  it.each([
    ['yes-no', 'yes-no', 'y', 'y'], ['arrow menu', 'arrow-menu', '1', DOWN],
  ])('sends no Enter after Esc has cancelled the answer to a %s prompt', (menu, kind, key, typed) => {
    const { iv, writes, draw } = makeTerminal(rawOf(menu));
    const notTaken = vi.fn();
    iv.on('answer-not-taken', notTaken);
    iv.respondToPrompt({ kind, key });
    vi.advanceTimersByTime(100);
    expect(iv.sendKeystroke('esc')).toBe(true);
    // What Claude shows next is read at once, not when the answer gives up.
    draw('\x1b[2J\x1b[HWhich runner?\r\n❯ 1. Vitest\r\n  2. Jest\r\n', 400);
    expect(iv.detector.shown.question).toBe('Which runner?');
    vi.advanceTimersByTime(5000);
    expect(writes).toEqual([typed, '\x1b']);
    expect(notTaken).not.toHaveBeenCalled();
  });

  it('nor when Claude draws nothing for the Esc', () => {
    const { iv, writes } = makeTerminal(rawOf('yes-no'));
    iv.respondToPrompt({ kind: 'yes-no', key: 'y' });
    vi.advanceTimersByTime(100);
    iv.sendKeystroke('esc');
    vi.advanceTimersByTime(5000);
    expect(writes).toEqual(['y', '\x1b']);
  });

  it('types no free text after Esc, and says so once', () => {
    for (const kind of ['numbered', 'arrow-menu']) {
      const h = freeText(kind);
      vi.advanceTimersByTime(100);
      h.iv.sendKeystroke('esc');
      vi.advanceTimersByTime(300);
      expect(h.calls()).toEqual([0, 0, 1]);
      vi.advanceTimersByTime(5000);
      expect(h.writes).toEqual([kind === 'numbered' ? '2' : DOWN, '\x1b']);
      expect(h.calls()).toEqual([0, 0, 1]);
      expect(h.session._pendingPromptAnswerDelivery).toBeNull();
      expect(h.pty.resize).not.toHaveBeenCalled();
    }
  });
});

// Text typed straight into the screen: a message, a slash command, !enter.
describe('text and Enter while a permission dialog has just been drawn', () => {
  const session = ({ gated = true } = {}) => {
    const t = makeTerminal();
    t.iv.permissionDialogs = gated;
    t.withheld = vi.fn();
    t.iv.on('enter-withheld', t.withheld);
    return t;
  };
  const sent = [expect.stringContaining('/compact'), '\r'];

  it.each([['whole', [DIALOG]], ['in two parts', [HALF_DRAWN, DIALOG.slice(HALF_DRAWN.length)]],
    ['with a lot drawn below it', [DIALOG + 'status '.repeat(300)]]])('types nothing (%s)', (_, parts) => {
    const t = session();
    for (const part of parts) t.draw(part, 5);
    expect(t.iv.sendText('/compact')).toBe(false);
    expect(t.iv.sendKeystroke('enter')).toBe(false);
    expect(t.iv.sendKeystroke('esc')).toBe(true);
    expect(t.writes).toEqual(['\x1b']);
  });

  it('recognises the dialog wherever its output is cut, inside an escape code too', () => {
    // With the codes Claude also sends that draw nothing: a character set, and
    // a window title ended either way.
    const raw = DIALOG.replace('1. Yes', '1.\x1b[1C\x1b]0;a title\x07Y\x1b(Be\x1b]0;another\x1b\\s');
    const seen = (parts) => {
      const t = session();
      for (const part of parts) t.draw(part, 1);
      return t.iv.dialogJustDrawn();
    };
    expect(seen([raw])).toBe(true);
    const missed = [];
    for (let i = 1; i < raw.length; i++) if (!seen([raw.slice(0, i), raw.slice(i)])) missed.push(i);
    expect(missed).toEqual([]);
    expect(seen([...raw])).toBe(true);
  });

  it('still sees a dialog after an escape code that is never finished', () => {
    const t = session();
    t.draw(`\x1b]0;${'x'.repeat(10000)}`, 1);
    t.draw('Do you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\n', 1);
    expect(t.iv.dialogJustDrawn()).toBe(true);
  });

  it('holds back the Enter of text already typed, and says so', () => {
    const t = session();
    expect(t.iv.sendText('/compact')).toBe(true);
    vi.advanceTimersByTime(450);
    t.draw(DIALOG, 5000);
    expect(t.writes).toEqual([sent[0]]);
    expect(t.withheld).toHaveBeenCalledOnce();
  });

  describe('an answer left in the input box', () => {
    const left = () => {
      const t = makeTerminal();
      t.blocked = false;
      t.iv.inputGuard = () => t.blocked;
      t.ended = vi.fn();
      expect(t.iv.sendText('use both', t.ended)).toBe(true);
      t.blocked = true;
      vi.advanceTimersByTime(600);
      t.blocked = false;
      expect(t.ended.mock.calls).toEqual([['withheld']]);
      return t;
    };

    it('counts as done once the Enter sent for it goes in, and only once', () => {
      const t = left();
      expect(t.iv.sendKeystroke('enter', { submitsAnswer: true })).toBe(true);
      expect(t.iv.sendKeystroke('enter', { submitsAnswer: true })).toBe(true);
      expect(t.ended.mock.calls).toEqual([['withheld'], ['done']]);
      expect(t.writes.slice(1)).toEqual(['\r', '\r']);
    });

    it('does not while that Enter is held back too, by the dialog that is drawn only now', () => {
      const t = left();
      t.blocked = true;
      t.draw(DIALOG, 5000);
      t.blocked = true;
      expect(t.iv.sendKeystroke('enter', { submitsAnswer: true })).toBe(false);
      t.blocked = false;
      expect(t.iv.sendKeystroke('enter', { submitsAnswer: true })).toBe(true);
      expect(t.ended.mock.calls).toEqual([['withheld'], ['done']]);
    });

    it('does not when a question was read before its own Enter was held back', () => {
      const t = makeTerminal();
      t.ended = vi.fn();
      expect(t.iv.sendText('use both', t.ended)).toBe(true);
      t.draw(rawOf('arrow menu'), 100);
      t.iv.inputGuard = () => true;
      vi.advanceTimersByTime(600);
      t.iv.inputGuard = () => false;
      expect(t.iv.sendKeystroke('enter', { submitsAnswer: true })).toBe(true);
      expect(t.ended.mock.calls).toEqual([['withheld']]);
    });

    // Read while input was held back, such a question passes for a dialog.
    const YES_NO = 'Do you want to ship it?\r\n\x1b[36m❯ 1. Yes\x1b[39m\r\n  2. No\r\n';
    it.each([
      ['still open', () => {}],
      ['being drawn again', (t) => t.draw(YES_NO, 5)],
      ['followed by another that is not read yet', (t) => t.draw(`\x1b[2J\x1b[H${rawOf('arrow menu')}`, 5)],
    ])('does not while a question that offers Yes and No is %s', (_, then) => {
      const t = left();
      t.blocked = true;
      t.draw(YES_NO, 5000);
      t.blocked = false;
      then(t);
      expect(t.iv.sendKeystroke('enter', { submitsAnswer: true })).toBe(true);
      vi.advanceTimersByTime(5000);
      expect(t.iv.sendKeystroke('enter', { submitsAnswer: true })).toBe(true);
      expect(t.ended.mock.calls).toEqual([['withheld']]);
    });

    it('does not after a question of its own that offers Yes and No, even one read while input was held back', () => {
      const t = left();
      t.blocked = true;
      t.draw('Ship it?\r\n\x1b[36m❯ 1. Yes\x1b[39m\r\n  2. No\r\n', 5000);
      t.blocked = false;
      t.draw('\x1b[2J\x1b[H● Shipped\r\n❯ use both', 5000);
      expect(t.iv.sendKeystroke('enter', { submitsAnswer: true })).toBe(true);
      expect(t.ended.mock.calls).toEqual([['withheld']]);
    });

    it('does while Claude works on after the dialog closed, its spinner drawn several times a second', () => {
      const t = left();
      t.blocked = true;
      t.draw(DIALOG, 5000);
      t.blocked = false;
      t.draw('\x1b[2J\x1b[H● Ran the command\r\n✻ Working…\r\n❯ use both', 120);
      for (let i = 0; i < 20; i++) t.draw(`\x1b[2;1H${'✻✶✢·'[i % 4]} Working… (${i}s)`, 120);
      expect(t.iv.detector.settled).toBe(false);
      expect(t.iv.sendKeystroke('enter', { submitsAnswer: true })).toBe(true);
      expect(t.ended.mock.calls).toEqual([['withheld'], ['done']]);
    });

    it('does not once the chat is to show a question that passed for a dialog', () => {
      const t = left();
      t.blocked = true;
      t.draw(YES_NO, 5000);
      t.blocked = false;
      t.draw('\x1b[1A\x1b[2K✻ Working', 5000);
      t.iv.dropWithheldAnswer();
      expect(t.iv.sendKeystroke('enter', { submitsAnswer: true })).toBe(true);
      expect(t.ended.mock.calls).toEqual([['withheld']]);
      expect(source).toMatch(/const surfaceIvPrompt = \(prompt\) => \{[^}]*?iv\.dropWithheldAnswer\(\);/);
    });

    it('does once the dialog read while input was held back has closed', () => {
      const t = left();
      t.blocked = true;
      t.draw(DIALOG, 5000);
      t.blocked = false;
      t.draw('\x1b[2J\x1b[H● Ran the command\r\n❯ use both', 5000);
      expect(t.iv.sendKeystroke('enter', { submitsAnswer: true })).toBe(true);
      expect(t.ended.mock.calls).toEqual([['withheld'], ['done']]);
    });

    it.each([
      ['Esc', (iv) => iv.sendKeystroke('esc')],
      ['an Enter meant for something else', (iv) => iv.sendKeystroke('enter')],
      ['other text', (iv) => { iv.sendText('/compact'); vi.advanceTimersByTime(600); }],
      ['a new question', (_iv, t) => t.draw(rawOf('arrow menu'))],
      // Its options read like a permission dialog's, but nothing holds input back.
      ['a new question that offers Yes and No', (_iv, t) => t.draw('Ship it?\r\n\x1b[36m❯ 1. Yes\x1b[39m\r\n  2. No\r\n', 5000)],
    ])('does not after %s', (_, first) => {
      const t = left();
      first(t.iv, t);
      expect(t.iv.sendKeystroke('enter', { submitsAnswer: true })).toBe(true);
      expect(t.ended.mock.calls).toEqual([['withheld']]);
    });
  });

  it('does not say the permission was answered before there is a card for it', () => {
    const h = setup(null);
    h.session.iv.permissionDialogs = true;
    h.dialog.unanswered = 0;
    h.draw(DIALOG, 5);
    expect(h.context.permissionDialogNotice(h.session)).toMatch(/has just asked for a permission.*in a moment\.$/);
    h.session._permAnsweredAt = Date.now();
    expect(h.context.permissionDialogNotice(h.session)).toContain('still picking up your answer');
    h.dialog.unanswered = 1;
    expect(h.context.permissionDialogNotice(h.session)).toContain('Answer the card first');
  });

  it('is not held up by a question that reads like a dialog', () => {
    const t = session();
    t.draw('Do you want to use the cache?\r\n❯ 1. Yes, use it\r\n  2. Skip this time\r\n');
    expect(t.iv.respondToPrompt({ kind: 'numbered', key: '2' })).toBe(true);
    expect(t.writes).toEqual(['2']);
  });

  it('leaves later dialogs to the hook, which has reported them by then', () => {
    const t = session();
    t.draw(DIALOG, 3000);
    expect(t.iv.inputBlocked()).toBe(false);
  });

  it.each([
    ['Claude only wrote "do you want to"', { gated: true }, 'Do you want to keep it?\r\n'],
    ['Claude is working', { gated: true }, '\x1b[1A✻ Working… (3s)\r\n'],
    ['the session shows no permission dialogs', { gated: false }, DIALOG],
  ])('types as before when %s', (_, opts, out) => {
    const t = session(opts);
    t.draw(out, 5);
    expect(t.iv.sendText('/compact')).toBe(true);
    vi.advanceTimersByTime(450);
    t.draw(out, 1000);
    expect(t.writes).toEqual(sent);
    expect(t.withheld).not.toHaveBeenCalled();
  });
});

// Enter was held back, so the user is told and sees the question again. What
// the first try left behind must not stand in the way of the second.
// A rescue keystroke (!enter, !esc) as the chat sends it.
const rescue = async (h, key) => {
  h.context.journalSessionCommandCtx = () => ({ sendReply: h.session.sendCallback });
  h.context.cancelInteractivePrompt = cancelInteractivePrompt;
  h.context.dispatchJournalRescueKeystroke = async (_text, _iv, { sendRescueKeystroke }) => { await sendRescueKeystroke(key); return true; };
  await h.context.journalRouteTextToSession(h.session, `!${key}`);
  h.context.dispatchJournalRescueKeystroke = async () => false;
};

describe('a second answer after the Enter of the first was held back', () => {
  const FREE = 'Which one?\r\n❯ First\r\n  Type something else\r\n';
  const start = (raw = rawOf('arrow menu')) => {
    const h = setup(null);
    h.dialog.hidden = false;
    h.context.joinHeldTurn = joinHeldTurn;
    h.context.sendDelayedPromptAnswer = sendDelayedPromptAnswer;
    h.session.currentTurn = { causes: [{ kind: 'user_message', ref: 'convo:1' }] };
    // As index.js wires them.
    h.iv = h.session.iv;
    h.asked = [];
    h.iv.on('prompt', (p) => { h.session.pendingInteractivePrompt = p; h.session.busy = false; h.asked.push(p.id); });
    h.notTaken = vi.fn(() => h.iv.redraw());
    h.iv.on('answer-not-taken', h.notTaken);
    h.draw(raw);
    // The keys go in, then the hook's card holds the Enter back.
    h.holdBack = () => {
      h.dialog.hidden = true;
      vi.advanceTimersByTime(2500);
      expect(h.writes).toEqual([DOWN]);
      expect(h.notTaken).toHaveBeenCalledOnce();
      h.dialog.hidden = false;
      h.claude.row = 0;
      h.draw(`\x1b[2J\x1b[H${raw}`);
      expect(h.asked).toHaveLength(2);
      expect(h.asked[0]).not.toBe(h.asked[1]);
    };
    return h;
  };
  const taken = [DOWN, DOWN, '\r'];

  it('takes it typed', async () => {
    const h = start();
    const causes = [{ kind: 'user_message', ref: 'convo:2' }];
    await h.context.journalRouteTextToSession(h.session, '2', { causes });
    h.holdBack();
    await h.context.journalRouteTextToSession(h.session, '2', { causes: [{ kind: 'user_message', ref: 'convo:3' }] });
    vi.advanceTimersByTime(3000);
    expect(h.writes).toEqual(taken);
    expect(h.session.pendingInteractivePrompt).toBeNull();
    expect(h.session.currentTurn.causes.map((c) => c.ref)).toContain('convo:3');
  });

  it('takes it tapped, and refuses a tap on the first card', () => {
    const h = start();
    const tap = (seq) => ({ choice: promptButtons(h.session.pendingInteractivePrompt).buttons[1].value, seq });
    const first = tap(1);
    h.context.journalOnPromptReply(h.session, first, { seq: 2, convoId: 'convo' });
    h.holdBack();
    h.context.journalOnPromptReply(h.session, first, { seq: 3, convoId: 'convo' });
    expect(h.writes).toEqual([DOWN]);
    h.context.journalOnPromptReply(h.session, tap(4), { seq: 5, convoId: 'convo' });
    vi.advanceTimersByTime(3000);
    expect(h.writes).toEqual(taken);
  });

  it('takes free text', async () => {
    const h = start(FREE);
    await h.context.journalRouteTextToSession(h.session, 'use both');
    h.holdBack();
    expect(h.session._pendingPromptAnswerDelivery).toBeNull();
    h.claude.screen = FIELD;
    await h.context.journalRouteTextToSession(h.session, 'use both');
    vi.advanceTimersByTime(4000);
    expect(h.writes).toEqual([...taken, expect.stringContaining('use both'), '\r']);
    expect(h.context.recordUserAnswer.mock.calls.map((c) => c[1])).toEqual(['use both']);
  });

  it('takes the same /wake again, well inside its duplicate window', async () => {
    const h = start();
    const wake = createWakeHandler({
      convoId: 'convo', text: '2', findSession: () => h.session, resumeConvo: () => null, publishNotice() {},
      routeText: (session, text) => h.context.journalRouteTextToSession(session, text, { bridgeOrigin: true, untilDelivered: true }),
      isPending: (session) => !!(session.busy || session.queuedMessages?.length || session._resumeOutbox?.length),
    });
    // The first one's Enter was held back, so it was not delivered.
    let result = wake();
    await vi.advanceTimersByTimeAsync(0);
    h.holdBack();
    expect((await result).status).toBe(503);
    result = wake();
    await vi.advanceTimersByTimeAsync(3000);
    expect((await result).body).toEqual({ ok: true, resumed: false });
    expect(h.writes).toEqual(taken);
  });

  it('tells /wake no, and confirms nothing, when the Enter after free text is held back', async () => {
    const h = start(FREE);
    h.claude.screen = FIELD;
    const wake = createWakeHandler({
      convoId: 'convo', text: '1. and add tests', findSession: () => h.session, resumeConvo: () => null, publishNotice() {},
      routeText: (session, text) => h.context.journalRouteTextToSession(session, text, { bridgeOrigin: true, untilDelivered: true }),
      isPending: () => false,
    });
    for (const [hidden, status, confirmed] of [[true, 503, 0], [false, 200, 1]]) {
      const result = wake();
      const sent = h.writes.length;
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 400 && !h.writes.slice(sent).some((w) => w.includes('add tests')); i++) await vi.advanceTimersByTimeAsync(10);
      h.dialog.hidden = hidden;
      await vi.advanceTimersByTimeAsync(600);
      expect((await result).status).toBe(status);
      expect(h.told().filter((t) => t.startsWith('→ Sent'))).toHaveLength(confirmed);
      expect(h.context.recordUserAnswer).toHaveBeenCalledTimes(confirmed);
      h.dialog.hidden = false;
      h.claude.row = 0;
      if (hidden) h.draw(`\r\n\x1b[2J\x1b[H${FREE}`);
    }
  });

  // Free text goes in, and a permission card holds its Enter back.
  const heldBack = async (h, text, route) => {
    h.claude.screen = FIELD;
    const result = route();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 400 && !h.writes.some((w) => w.includes(text)); i++) await vi.advanceTimersByTimeAsync(10);
    h.dialog.hidden = true;
    await vi.advanceTimersByTimeAsync(600);
    h.dialog.hidden = false;
    expect(h.writes.at(-1)).toContain(text);
    expect(h.context.recordUserAnswer).not.toHaveBeenCalled();
    return result;
  };

  it('records free text once !enter submits it', async () => {
    const h = start(FREE);
    await heldBack(h, 'use both', () => h.context.journalRouteTextToSession(h.session, 'use both'));
    await rescue(h, 'enter');
    expect(h.writes.at(-1)).toBe('\r');
    expect(h.context.recordUserAnswer.mock.calls.map((c) => c[1])).toEqual(['use both']);
    await rescue(h, 'enter');
    expect(h.context.recordUserAnswer).toHaveBeenCalledOnce();
  });

  it.each([
    ['after !esc', async (h) => rescue(h, 'esc')],
    ['while another question is open', async (h) => h.draw(`\r\n\x1b[2J\x1b[H${rawOf('arrow menu')}`, 2000)],
  ])('does not record it %s', async (_, first) => {
    const h = start(FREE);
    await heldBack(h, 'use both', () => h.context.journalRouteTextToSession(h.session, 'use both'));
    await first(h);
    await rescue(h, 'enter');
    expect(h.told().at(-1)).toContain('Sent Enter');
    await rescue(h, 'enter');
    expect(h.context.recordUserAnswer).not.toHaveBeenCalled();
  });

  it('counts a /wake as delivered once !enter submits it, so its retry is not typed again', async () => {
    const h = start(FREE);
    const text = '1. and add tests';
    const wake = createWakeHandler({
      convoId: 'convo', text, findSession: () => h.session, resumeConvo: () => null, publishNotice() {},
      routeText: (session, t, opts) => h.context.journalRouteTextToSession(session, t, { bridgeOrigin: true, untilDelivered: true, ...opts }),
      isPending: () => true,
    });
    expect((await heldBack(h, text, wake)).status).toBe(503);
    await rescue(h, 'enter');
    expect(h.context.recordUserAnswer.mock.calls.map((c) => c[1])).toEqual([text]);
    const typed = h.writes.length;
    expect((await wake()).body).toEqual({ ok: true, coalesced: true });
    expect(h.writes).toHaveLength(typed);
  });

  it.each([['typed', 'yes, and once more'], ['tapped', null]])('records and confirms only the one that went in (%s)', async (_, note) => {
    const h = start();
    const answer = () => (note ? h.context.journalRouteTextToSession(h.session, '2')
      : h.context.journalOnPromptReply(h.session, { choice: promptButtons(h.session.pendingInteractivePrompt).buttons[1].value }, { seq: 1, convoId: 'convo' }));
    await answer();
    expect(h.session._pendingPromptAnswerDelivery).toBeTruthy();
    h.holdBack();
    expect(h.context.recordUserAnswer).not.toHaveBeenCalled();
    expect(h.told().filter((t) => t.startsWith('→ Sent'))).toEqual([]);
    await answer();
    vi.advanceTimersByTime(3000);
    expect(h.context.recordUserAnswer).toHaveBeenCalledOnce();
    expect(h.told().filter((t) => t.startsWith('→ Sent'))).toHaveLength(note ? 1 : 0);
    expect(h.session._pendingPromptAnswerDelivery).toBeNull();
  });
});

// Until its Enter is in, an answered menu is still open.
describe('while an answer is still going in', () => {
  const answering = async (raw = rawOf('arrow menu'), reply = '2', typed = [DOWN]) => {
    const h = setup(null);
    h.context.sendDelayedPromptAnswer = sendDelayedPromptAnswer;
    h.claude.screen = FIELD;
    h.dialog.hidden = false;
    h.dialog.unanswered = 0;
    h.session.iv.detector.on('prompt', (p) => { h.session.pendingInteractivePrompt = p; });
    h.draw(raw);
    await h.context.journalRouteTextToSession(h.session, reply);
    vi.advanceTimersByTime(20);
    expect(h.writes).toEqual(typed);
    return h;
  };

  it('says so to !enter, and leaves the permission card out of it', async () => {
    const h = await answering();
    await rescue(h, 'enter');
    expect(h.told()).toEqual([expect.stringContaining('last answer is still going in')]);
    vi.advanceTimersByTime(3000);
    expect(h.writes).toEqual([DOWN, '\r']);
    await rescue(h, 'enter');
    expect(h.told().at(-1)).toContain('Sent Enter');
    // Nor into what may be a menu that is still being drawn after a Submit.
    vi.spyOn(h.session.iv, 'menuUnread', 'get').mockReturnValue(true);
    await rescue(h, 'enter');
    expect(h.told().at(-1)).toContain('screen is changing');
    expect(h.writes).toEqual([DOWN, '\r', '\r']);
  });

  it('says so for /login and /logout sent before the Enter of its text, not to restart', async () => {
    const h = await answering('Which one?\r\n❯ First\r\n  Type something else\r\n', 'use both');
    for (let i = 0; i < 400 && !h.writes.some((w) => w.includes('use both')); i++) vi.advanceTimersByTime(10);
    vm.runInContext(sourceOf('accountCommandNotTypedNotice'), h.context);
    const typed = h.writes.length;
    expect(h.session.iv.sendText('/logout')).toBe(false);
    expect(h.context.accountCommandNotTypedNotice(h.session, 'logout')).toContain('last answer is still going in');
    vi.advanceTimersByTime(600);
    expect(h.writes.slice(typed)).toEqual(['\r']);
    // Afterwards, a screen that takes no text is one to restart.
    expect(h.context.accountCommandNotTypedNotice(h.session, 'logout')).toContain('/restart, then /logout again');
    expect(source).toContain('await sendReply(accountCommandNotTypedNotice(session, cmdWord));');
    // The same while a tick, or a Submit after typed text, is not on the screen yet.
    vi.spyOn(h.session.iv, 'answerGoingIn', 'get').mockReturnValue(true);
    expect(h.context.accountCommandNotTypedNotice(h.session, 'logout')).toContain('last answer is still going in');
    expect(source.match(/Could not reach the session TUI/g)).toHaveLength(1);
  });

  it.each(['its Enter', 'a tick'])('says so to a message sent before %s is in, which starts and ends no turn', async (waitsFor) => {
    const h = await answering();
    if (waitsFor === 'a tick') {
      vi.advanceTimersByTime(3000);
      expect(h.session._pendingPromptAnswerDelivery).toBeNull();
      vi.spyOn(h.session.iv, 'answerGoingIn', 'get').mockReturnValue(true);
    }
    const toldBefore = h.told().length;
    const send = vm.runInContext(`${sourceOf('sendToSession')}\n${sourceOf('reportSessionSendFailure')}\nsendToSession`, Object.assign(h.context, {
      accountLock: { isLocked: () => false }, notePreReapTurnStart() {}, inflightMarker: { noteTurnEnd: vi.fn() }, AGENT_CODEX: 'codex',
    }));
    const turn = h.session.currentTurn = { causes: [] };
    h.session.busy = true;
    expect(send(h.session, [{ type: 'text', text: 'and then run the tests' }])).toBe(false);
    expect(h.told().slice(toldBefore)).toEqual([expect.stringContaining('last answer is still going in')]);
    expect(h.context.inflightMarker.noteTurnEnd).not.toHaveBeenCalled();
    expect([h.session.busy, h.session.currentTurn]).toEqual([true, turn]);
  });

  describe('and a room message arrives', () => {
    const IDLE = '\x1b[2J\x1b[H❯ \r\n? for shortcuts';
    const arrive = async ({ menu = [], until = () => true, keys = [DOWN, '\r'] } = {}) => {
      const h = await answering(...menu);
      Object.assign(h.context, {
        signInDialogHoldsInput: () => false, isIdleReadyScreen, setTimeout, Date,
        maybeFlushRoomDelivery: (s) => { if (!h.context.sessionOccupiedForRoomDelivery(s)) h.rooms.flush(s, 'room'); },
      });
      const looks = source.match(/^const MENU_CLOSE_\w+ = .*$/gm)?.join('\n') ?? '';
      const wired = source.match(/^ {2}(iv\.on\('answer-(?:settled|delivery-ended)', .*\);)$/m)?.[1] ?? '';
      const flush = source.includes('function flushWhenMenuCloses(') ? sourceOf('flushWhenMenuCloses') : '';
      vm.runInContext(`${looks}\n${sourceOf('sessionOccupiedForRoomDelivery')}\n${flush}\nfunction wire(session, iv) { ${wired} }`, h.context);
      h.context.wire(h.session, h.session.iv);
      h.injected = vi.fn(() => true);
      h.rooms = createRoomDelivery({ isBusy: (s) => h.context.sessionOccupiedForRoomDelivery(s), injectTurn: h.injected });
      for (let i = 0; i < 300 && !until(h.writes); i++) vi.advanceTimersByTime(10);
      expect(until(h.writes)).toBe(true);
      h.rooms.deliver(h.session, 'room', { roomId: 'r1', roomTitle: 'Room', from: 'peer', body: 'hello', at: 1 });
      expect(h.injected).not.toHaveBeenCalled();
      expect(h.rooms.pendingCount('room')).toBe(1);
      for (let i = 0; i < 300 && h.writes.length < keys.length; i++) vi.advanceTimersByTime(10);
      expect(h.writes).toEqual(keys);
      return h;
    };
    const TEXT = [expect.stringContaining('use both'), '\r'];

    it('delivers it once a menu that ends no turn has closed', async () => {
      const h = await arrive();
      vi.advanceTimersByTime(1200);
      h.draw(IDLE, 1000);
      expect(h.injected).toHaveBeenCalledOnce();
      expect(h.injected.mock.calls[0][1]).toContain('hello');
      expect(h.rooms.pendingCount('room')).toBe(0);
    });

    it.each([
      ['a numbered', 'Which one?\r\n❯ 1. First\r\n  2. Type something else\r\n', ['2']],
      ['an arrow', 'Which one?\r\n❯ First\r\n  Type something else\r\n', [DOWN, '\r']],
    ])('holds it through free text for %s menu, until the text has had its Enter and the menu has closed', async (_, raw, picked) => {
      const hasText = (writes) => writes.some((w) => w.includes('use both'));
      for (const until of [() => true, hasText]) {
        const h = await arrive({ menu: [raw, 'use both', picked.slice(0, 1)], until, keys: [...picked, ...TEXT] });
        expect(h.injected).not.toHaveBeenCalled();
        h.draw(IDLE, 1000);
        expect(h.injected).toHaveBeenCalledOnce();
        expect(h.rooms.pendingCount('room')).toBe(0);
        expect(h.session.iv.listenerCount('pty-data')).toBe(0);
      }
    });

    it('looks for the closed menu once, after the last answer', async () => {
      const h = await arrive();
      vi.advanceTimersByTime(1200);
      h.draw(rawOf('numbered'));
      await h.context.journalRouteTextToSession(h.session, '1');
      vi.advanceTimersByTime(600);
      expect(h.session.iv.listenerCount('pty-data')).toBe(1);
      h.draw(IDLE, 1000);
      expect(h.injected).toHaveBeenCalledOnce();
      expect(h.session.iv.listenerCount('pty-data')).toBe(0);
    });

    it('leaves it for the end of the turn while Claude works on', async () => {
      const h = await arrive();
      h.draw('\x1b[2J\x1b[H✻ Working… (esc to interrupt)\r\n? for shortcuts', 8000);
      h.draw(IDLE, 8000);
      expect(h.injected).not.toHaveBeenCalled();
      expect(h.rooms.pendingCount('room')).toBe(1);
      expect(h.session.iv.listenerCount('pty-data')).toBe(0);
    });

    describe('with a Coordinator turn in the message queue', () => {
      const ROLE = 'You are now the Coordinator.';
      const queued = async () => {
        const h = await arrive();
        const { session, context } = h;
        session.roomId = 'room';
        h.sent = [];
        Object.assign(context, {
          sessions: new Map([['room', session]]),
          journalQueueMedia: async (s, { blocks }) => { (s.queuedMessages ||= []).push(blocks); },
          sendTextToSession: vi.fn(),
          flushPendingSessionQueue: vi.fn((s) => {
            h.sent.push(...s.queuedMessages.map(([block]) => block.text));
            s.queuedMessages = null;
            s.busy = true;
            return true;
          }),
          withoutMentions,
        });
        session._pendingPromptAnswerDelivery = {};
        await vm.runInContext(`${sourceOf('queueEditHoldReleased')}\n${sourceOf('deliverCoordinatorTurn')}\ndeliverCoordinatorTurn`, context)(session, ROLE);
        session._pendingPromptAnswerDelivery = null;
        expect(context.sendTextToSession).not.toHaveBeenCalled();
        expect(session.queuedMessages).toHaveLength(1);
        return h;
      };

      it('sends it once the menu has closed, and the room message after that turn', async () => {
        const h = await queued();
        h.draw(IDLE, 1000);
        expect(h.sent).toEqual([ROLE]);
        expect(h.session.queuedMessages).toBeNull();
        expect(h.injected).not.toHaveBeenCalled();
        h.session.busy = false;
        h.context.maybeFlushRoomDelivery(h.session);
        expect(h.injected).toHaveBeenCalledOnce();
      });

      it('delivers the room message when the queue cannot go yet', async () => {
        const h = await queued();
        h.context.flushPendingSessionQueue = vi.fn(() => false);
        h.draw(IDLE, 1000);
        expect(h.context.flushPendingSessionQueue).toHaveBeenCalledOnce();
        expect(h.session.queuedMessages).toHaveLength(1);
        expect(h.injected).toHaveBeenCalledOnce();
      });

      it('leaves it for the end of the turn while Claude works on, and never types it into the next question', async () => {
        for (const screen of ['\x1b[2J\x1b[H✻ Working… (esc to interrupt)\r\n? for shortcuts', `\x1b[2J\x1b[H${rawOf('yes-no')}`]) {
          const h = await queued();
          h.draw(screen, 8000);
          expect(h.sent).toEqual([]);
          expect(h.session.queuedMessages).toHaveLength(1);
        }
      });
    });

    it('does not deliver it into the next question', async () => {
      const h = await arrive();
      h.draw(`\x1b[2J\x1b[H${rawOf('yes-no')}`, 8000);
      expect(h.session.pendingInteractivePrompt).toBeTruthy();
      expect(h.injected).not.toHaveBeenCalled();
    });
  });

  it('holds what comes after !esc until the menu is seen to close', async () => {
    const h = await answering();
    await rescue(h, 'esc');
    expect(h.writes).toEqual([DOWN, '\x1b']);
    expect(h.told().at(-1)).toContain('Replies stay blocked');
    // Claude leaves the menu up and draws it again.
    h.draw(`\x1b[2J\x1b[H${rawOf('arrow menu')}`, 5000);
    await h.context.journalRouteTextToSession(h.session, 'and then run the tests');
    expect(h.context.sendTextToSession).not.toHaveBeenCalled();
    expect(h.told().at(-1)).toBe(INCOMPLETE_PROMPT_NOTICE);
    h.draw('\x1b[2J\x1b[HReady\r\n? for shortcuts');
    await h.context.journalRouteTextToSession(h.session, 'and then run the tests');
    expect(h.context.sendTextToSession).toHaveBeenCalledOnce();
    expect(h.context.recordUserAnswer).not.toHaveBeenCalled();
    expect(h.session._pendingPromptAnswerDelivery).toBeNull();
  });
});

describe('the log line for an answer that was refused', () => {
  it('says how much was drawn and how often, never what', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const h = setup(numbered);
      h.dialog.hidden = false;
      for (let i = 0; i < 2; i++) {
        h.session.pendingInteractivePrompt = h.prompt;
        h.draw('\rtokens: 1234', 400);
        await h.context.journalRouteTextToSession(h.session, '2');
        vi.advanceTimersByTime(100);
      }
      expect(h.writes).toEqual([]);
      expect(log.mock.calls.map((c) => c[0])).toEqual([
        '[iv] room: answer refused (11 characters drawn since the prompt was read; 1 in this session)',
        '[iv] room: answer refused (22 characters drawn since the prompt was read; 2 in this session)',
      ]);
      log.mockClear();
      const direct = makeTerminal(rawOf('arrow menu'));
      direct.claude.reacts = false;
      direct.iv.respondToPrompt({ kind: 'arrow-menu', key: '1' });
      direct.draw('secret words', 3000);
      direct.draw('more', 400);
      expect(direct.iv.respondToPrompt({ kind: 'arrow-menu', key: '1' })).toBe(false);
      expect(log.mock.calls.map((c) => c[0])).toEqual([
        expect.stringMatching(/^\[iv\] room: Enter withheld \(\d+ characters drawn .*; 1 in this session\)$/),
        expect.stringMatching(/^\[iv\] room: answer refused \(\d+ characters drawn .*; 2 in this session\)$/),
      ]);
    } finally {
      log.mockRestore();
    }
  });
});
