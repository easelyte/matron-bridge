// A permission dialog hidden from the chat owns the terminal: a late answer to
// an OLDER question must not be typed into it, and must not be lost either.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InteractiveSession } from '../lib/interactive-session.js';
import { promptButtons, promptResponseForButton, resolveInteractivePromptChoice, INCOMPLETE_PROMPT_NOTICE } from '../lib/prompt-buttons.js';
import { parseOptionReply } from '../lib/prompt-reply.js';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function sourceOf(name) {
  const start = source.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
  if (start === -1) throw new Error(`function ${name} not found in index.js`);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}
const notices = source.match(/^const PERMISSION_(CARD_WAITING|ANSWER_PENDING)_NOTICE = .*$/gm).join('\n');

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

function makeTerminal() {
  const writes = [];
  const tail = new EventEmitter();
  tail.stop = () => Promise.resolve();
  const pty = { onData() {}, onExit() {}, write: (d) => writes.push(d) };
  const iv = new InteractiveSession({ roomId: 'room', workdir: '/tmp', sessionId: 'session', ptyHandle: pty, tail });
  iv.alive = true;
  iv.pty = pty;
  iv.detector.reset = vi.fn();
  return { iv, writes };
}

function setup(prompt) {
  const { iv, writes } = makeTerminal();
  const dialog = { hidden: true, unanswered: 1 };
  iv.inputGuard = () => dialog.hidden;
  const session = { alive: true, roomId: 'room', iv, pendingInteractivePrompt: prompt, sendCallback: vi.fn() };
  const explicit = {
    console: { log() {}, warn() {} },
    promptButtons, promptResponseForButton, resolveInteractivePromptChoice, parseOptionReply, INCOMPLETE_PROMPT_NOTICE,
    permissionDialogHidden: () => dialog.hidden,
    permissionRegistry: { pendingFor: () => dialog.unanswered },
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
  const lifted = ['permissionDialogNotice', 'journalRouteTextToSession', 'maybeResolveInteractivePrompt', 'journalRoutePromptReply', 'journalOnPromptReply']
    .map(sourceOf).join('\n');
  const context = { ...explicit };
  for (const [, name] of lifted.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await'].includes(name)) continue;
    if (!(name in context) && !(name in globalThis) && !lifted.includes(`function ${name}(`)) context[name] = vi.fn();
  }
  vm.createContext(context);
  vm.runInContext(`${notices}\n${lifted}`, context);
  const told = () => [...session.sendCallback.mock.calls, ...context.journalPublishNotice.mock.calls.map((c) => c.slice(1))]
    .map((c) => String(c[0]));
  return { session, context, writes, dialog, told };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('an older prompt answered while a hidden permission dialog is up', () => {
  it.each([
    ['numbered', numbered, '2', ['2', '\r']],
    ['arrow menu', arrowMenu, '2', [DOWN, '\r']],
    ['yes-no', yesNo, 'yes', ['y', '\r']],
  ])('keeps a typed reply to a %s prompt off the terminal, then accepts it', async (_, prompt, reply, keys) => {
    const h = setup(prompt);
    expect(await h.context.journalRouteTextToSession(h.session, reply)).toBe(false);
    vi.runAllTimers();
    expect(h.writes).toEqual([]);
    expect(h.session.pendingInteractivePrompt).toBe(prompt);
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
    expect(h.session.pendingInteractivePrompt).toBe(yesNo);
    expect(h.context.sendTextToSession).not.toHaveBeenCalled();
    expect(h.told()).toEqual([expect.stringContaining('Answer the card first')]);
  });

  it('asks for a moment, not for the card, once the card is answered but not collected', async () => {
    const h = setup(numbered);
    h.dialog.unanswered = 0;
    await h.context.journalRouteTextToSession(h.session, '2');
    h.context.journalOnPromptReply(h.session, { choice: promptButtons(numbered).buttons[1].value }, { seq: 1, convoId: 'convo' });
    vi.runAllTimers();
    expect(h.writes).toEqual([]);
    expect(h.session.pendingInteractivePrompt).toBe(numbered);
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
    expect(h.session.pendingInteractivePrompt).toBe(numbered);
  });

  it('does not accept a tapped button, then accepts it once the card is answered', () => {
    const h = setup(numbered);
    const tap = { choice: promptButtons(numbered).buttons[1].value };
    h.context.journalOnPromptReply(h.session, tap, { seq: 1, convoId: 'convo' });
    vi.runAllTimers();
    expect(h.writes).toEqual([]);
    expect(h.session.pendingInteractivePrompt).toBe(numbered);
    expect(h.context.recordUserAnswer).not.toHaveBeenCalled();
    expect(h.context.joinHeldTurn).not.toHaveBeenCalled();
    expect(h.told()).toEqual([expect.stringContaining('Answer the card first')]);

    h.dialog.hidden = false;
    h.context.journalOnPromptReply(h.session, tap, { seq: 2, convoId: 'convo' });
    vi.runAllTimers();
    expect(h.writes).toEqual(['2', '\r']);
    expect(h.context.recordUserAnswer).toHaveBeenCalledWith(h.session, 'Second');
  });
});

describe('InteractiveSession.respondToPrompt and the input guard', () => {
  it.each([
    ['numbered', { kind: 'numbered', key: '12' }, ['1', '2']],
    ['arrow-menu', { kind: 'arrow-menu', key: '2' }, [DOWN, DOWN]],
  ])('types nothing for a %s answer while the guard is up', (_, response) => {
    const { iv, writes } = makeTerminal();
    iv.inputGuard = () => true;
    expect(iv.respondToPrompt(response)).toBe(false);
    vi.runAllTimers();
    expect(writes).toEqual([]);
    expect(iv.detector.reset).not.toHaveBeenCalled();
  });

  it.each([
    ['numbered', { kind: 'numbered', key: '12' }, ['1', '2']],
    ['arrow-menu', { kind: 'arrow-menu', key: '2' }, [DOWN, DOWN]],
  ])('sends no Enter for a %s answer when the guard comes up after the keys', (_, response, keys) => {
    const { iv, writes } = makeTerminal();
    let hidden = false;
    iv.inputGuard = () => hidden;
    expect(iv.respondToPrompt(response)).toBe(true);
    hidden = true;
    vi.runAllTimers();
    expect(writes).toEqual(keys);
  });
});
