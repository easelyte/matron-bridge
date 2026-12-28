import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { classifyScreen, PromptDetector } from '../lib/prompt-detector.js';
import { promptButtons, promptResponseForButton, resolveInteractivePromptChoice, cancelInteractivePrompt, INCOMPLETE_PROMPT_NOTICE } from '../lib/prompt-buttons.js';
import { sendPromptPick } from '../lib/prompt-answer-delivery.js';
import { effortAutoConfirmResponse } from '../lib/effort-tracker.js';
import { isTick, isEmptyTextRow } from '../lib/several-answers.js';

const menu = 'Pick one:\n❯ 1. Yes\n  2. No';
const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function sourceOf(name) {
  const start = source.indexOf(`function ${name}(`);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}
function harness(prompt) {
  const session = { pendingInteractivePrompt: prompt, sendCallback: vi.fn(), iv: { respondToPrompt: vi.fn(() => true) } };
  const context = vm.createContext({ promptButtons, promptResponseForButton, resolveInteractivePromptChoice,
    INCOMPLETE_PROMPT_NOTICE, sendPromptPick, isTick, isEmptyTextRow, joinHeldTurn: vi.fn(), recordUserAnswer: vi.fn(),
    noteEffortConfirmationAnswer: () => false, journalActivity: vi.fn(), journalSessionState: vi.fn(),
  });
  vm.runInContext(['journalRoutePromptReply', 'maybeResolveInteractivePrompt', 'handleUnclassifiedPrompt'].map(sourceOf).join('\n'), context);
  return { session, context };
}

it.each([
  ['line limit', Array.from({ length: 13 }, (_, i) => `command line ${i}`).join('\n') + '\n' + menu],
  ['separator', 'command head\n────────\n' + menu],
])('refuses a question cropped at the %s', (_, screen) => {
  const prompt = { ...classifyScreen(screen), id: 'one' };
  expect(prompt.kind).toBe('numbered');
  expect(prompt.questionComplete).toBe(false);
  expect(promptButtons(prompt)).toBeNull();
});

it('blocks oversized questions on both reply paths, including Enter', () => {
  const prompt = { ...classifyScreen('x'.repeat(8001) + '\n' + menu), id: 'one' };
  expect(prompt.questionComplete).toBe(false);
  const h = harness(prompt);
  expect(promptButtons(prompt)).toBeNull();
  expect(h.context.journalRoutePromptReply(h.session, { choice: 'prompt-opt:one:0' })).toBeNull();
  for (const reply of ['1', '!enter']) expect(h.context.maybeResolveInteractivePrompt(h.session, reply)).toBe('refused');
  expect(h.session.iv.respondToPrompt).not.toHaveBeenCalled();
  expect(h.context.maybeResolveInteractivePrompt(h.session, '!esc')).toBe(false);
});

it('cancellation holds menu repaints until a fresh idle screen confirms dismissal', () => {
  const detector = new PromptDetector();
  detector.promptIncomplete = true;
  const session = { pendingInteractivePrompt: { questionComplete: false }, pendingUnclassifiedPrompt: true,
    iv: { sendKeystroke: vi.fn(() => true), detector } };
  expect(cancelInteractivePrompt(session)).toBe(true);
  expect(session.pendingInteractivePrompt).toBeNull();
  expect(session.pendingUnclassifiedPrompt).toBe(true);
  expect(detector.promptIncomplete).toBe(true);
  const events = [];
  detector.on('prompt', prompt => events.push(prompt));
  detector.feed(menu);
  detector._check();
  expect(events).toHaveLength(0);
  detector.reset(); // transcript updates cannot acknowledge cancellation
  expect(detector.promptIncomplete).toBe(true);
  detector.feed('Ready\n? for shortcuts');
  detector._check();
  expect(session.pendingUnclassifiedPrompt).toBe(false);
  expect(detector.promptIncomplete).toBe(false);
  detector.feed(menu);
  detector._check();
  expect(events).toHaveLength(1);
  expect(events[0].questionComplete).toBe(true);
  clearTimeout(detector.timer);
  expect(session.iv.sendKeystroke).toHaveBeenCalledWith('esc');
});

it('keeps refusal state when cancellation cannot reach the terminal', () => {
  const prompt = { questionComplete: false };
  const session = { pendingInteractivePrompt: prompt, iv: { sendKeystroke: () => false } };
  expect(cancelInteractivePrompt(session)).toBe(false);
  expect(session.pendingInteractivePrompt).toBe(prompt);
});

it('blank repaint rows alone do not imply lost content', () => {
  const prompt = classifyScreen('\n'.repeat(80) + menu);
  expect(prompt.questionComplete).toBe(true);
});

it('does not approve a suffix of a tall menu', () => {
  const options = Array.from({ length: 60 }, (_, i) => `${i === 50 ? '❯ ' : ''}${i + 1}. Choice ${i + 1}`).join('\n');
  const prompt = classifyScreen('Choose:\n' + options);
  expect(prompt?.questionComplete).not.toBe(true);
});

it('does not send keystrokes from an unclassified prompt or retain an older menu', () => {
  const h = harness({ ...classifyScreen(menu), id: 'old' });
  h.context.handleUnclassifiedPrompt(h.session, { screen: 'incomplete' });
  expect(h.session.pendingInteractivePrompt).toBeNull();
  expect(h.session.pendingUnclassifiedPrompt).toBe(true);
  expect(h.session.sendCallback).toHaveBeenCalledWith(INCOMPLETE_PROMPT_NOTICE);
  expect(h.session.iv.respondToPrompt).not.toHaveBeenCalled();
  const start = source.indexOf('if (session.pendingUnclassifiedPrompt && session.iv');
  const route = source.slice(start, source.indexOf('\n  if (session.waitingForAnswer)', start));
  expect(route).toContain('INCOMPLETE_PROMPT_NOTICE');
  expect(route).not.toContain('respondToPrompt');
});

it('refuses a doubled tap after an identical next prompt is pending', () => {
  const first = { ...classifyScreen(menu), id: 'first' };
  const h = harness(first);
  const choice = promptButtons(first).buttons[0].value;
  expect(h.context.journalRoutePromptReply(h.session, { choice })).toBe('Yes');
  h.session.pendingInteractivePrompt = { ...first, id: 'next' };
  expect(h.context.journalRoutePromptReply(h.session, { choice, text: '1' })).toBeNull();
  expect(h.session.iv.respondToPrompt).toHaveBeenCalledTimes(1);
  expect(h.session.pendingInteractivePrompt.id).toBe('next');
});

it('does not auto-confirm an incomplete effort question', () => {
  const prompt = { ...classifyScreen(menu), question: 'Change effort level?', questionComplete: false };
  expect(effortAutoConfirmResponse({ _effort: { pending: 'high', autoConfirm: 'high' } }, prompt)).toBeNull();
});

it('only accepts a yes/no question at the end of the settled screen', () => {
  expect(classifyScreen('The log mentions (y/n) here.')).toBeNull();
  expect(classifyScreen('Proceed? (y/n)\nMore output')).toBeNull();
  expect(classifyScreen('Old question? (y/n)\n' + menu).kind).toBe('numbered');
  expect(classifyScreen('Proceed? (y/n)').questionComplete).toBe(true);
});

it('strips bidi controls from the question and options', () => {
  const prompt = classifyScreen('Pick \u202eone\u202c:\n❯ 1. \u2066Yes\u2069\n  2. No');
  expect(prompt.question).toBe('Pick one:');
  expect(prompt.options[0].label).toBe('Yes');
});

describe('detector capture safety', () => {
  it('latches a cropped byte buffer until reset and gives each occurrence a new ID', () => {
    const detector = new PromptDetector({ bufferLimit: menu.length });
    const events = [];
    detector.on('prompt', prompt => events.push(prompt));
    detector.feed('command head\n' + menu);
    detector._check();
    expect(events[0].questionComplete).toBe(false);
    detector.feed(menu);
    detector._check();
    expect(events).toHaveLength(1); // a repaint cannot restore the hidden command
    detector.cancelPendingPrompt(() => {});
    detector.feed('? for shortcuts');
    detector._check();
    detector.feed(menu);
    detector._check();
    expect(events[1].questionComplete).toBe(true);
    expect(events[1].id).not.toBe(events[0].id);
    detector.reset();
    detector.feed(menu);
    detector._check();
    expect(events[2].id).not.toBe(events[1].id);
    clearTimeout(detector.timer);
  });
});


it.each(['❯ 2. Yes\n  3. No', '❯ a) Yes\n  b) No'])('refuses options without a question: %s', screen => {
  const prompt = classifyScreen(screen);
  expect(prompt).not.toBeNull();
  expect(prompt.questionComplete).toBe(false);
  expect(promptButtons({ ...prompt, id: 'questionless' })).toBeNull();
});

it('holds automatic room delivery while an unclassified prompt is open', () => {
  const context = vm.createContext({ effortFlowHoldsInput: () => false, signInDialogHoldsInput: () => false });
  vm.runInContext(sourceOf('sessionOccupiedForRoomDelivery'), context);
  expect(context.sessionOccupiedForRoomDelivery({ pendingUnclassifiedPrompt: true })).toBe(true);
  expect(context.sessionOccupiedForRoomDelivery({})).toBe(false);
});

it('does not add refused text to the held turn', () => {
  const prompt = { ...classifyScreen(menu), id: 'one', questionComplete: false };
  const h = harness(prompt);
  const start = source.indexOf('  const interactiveAnswer = session.iv');
  const end = source.indexOf('  if (session.pendingUnclassifiedPrompt &&', start);
  vm.runInContext(`function route(session, trimmed, causes, untilDelivered, onLateDelivery) { ${source.slice(start, end)} }`, h.context);
  h.context.route(h.session, '1', [{ seq: 123 }]);
  expect(h.context.joinHeldTurn).not.toHaveBeenCalled();
  expect(h.session.iv.respondToPrompt).not.toHaveBeenCalled();
});

it('can recover a latched detector after lifecycle code cleared pending flags', () => {
  const detector = new PromptDetector();
  detector.promptIncomplete = true;
  const session = { iv: { detector, sendKeystroke: () => true } };
  expect(cancelInteractivePrompt(session)).toBe(true);
  expect(detector.cancelling).toBe(true);
  detector.confirmPromptDismissed();
  expect(detector.promptIncomplete).toBe(false);
  expect(detector.cancelling).toBe(false);
  expect(session.pendingUnclassifiedPrompt).toBe(false);
});
