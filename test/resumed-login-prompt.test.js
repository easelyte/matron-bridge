import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { promptCardQuestion } from '../lib/button-card-text.js';
import { InteractiveSession } from '../lib/interactive-session.js';
import { INCOMPLETE_PROMPT_NOTICE, promptButtons } from '../lib/prompt-buttons.js';
import { isIdleReadyScreen, isLoginSelectPrompt } from '../lib/prompt-detector.js';
import { classifyScreenCommand, runScreenCommand } from '../lib/screen-commands.js';
import { TerminalScreen } from '../lib/terminal-screen.js';

// Recorded from Claude 2.1.358 with a made-up chat: what it draws for
// `--resume` of a chat that quotes a menu, then for `/login`. The quoted menu
// is still on the screen, above the empty input box.
const { resumed, login } = JSON.parse(readFileSync(new URL('./fixtures/resumed-login-screen.json', import.meta.url), 'utf8'));
const clear = '\x1b[2J\x1b[H';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function sourceOf(name) {
  const start = source.indexOf(`function ${name}(`);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}

function harness() {
  let feed;
  const writes = [];
  const tail = new EventEmitter();
  const ptyHandle = {
    cols: 120, rows: 40,
    onData(callback) { feed = callback; },
    onExit() {},
    write(data) {
      writes.push(data);
      if (data === '\r' && writes.at(-2) === '\x1b[200~/login\x1b[201~') feed(login);
    },
  };
  const iv = new InteractiveSession({ roomId: 'room', workdir: '/tmp', sessionId: 'session', ptyHandle, tail });
  const session = {
    iv, alive: true, _awaitingInputReady: true, _resumeOutbox: [],
    _postReadySlashCommand: '/login', sendCallback: vi.fn(), sendButtonMessage: vi.fn(() => true),
  };
  const context = vm.createContext({
    setTimeout, clearTimeout, RESUME_READY_QUIET_MS: 800, RESUME_READY_HARDCAP_MS: 120_000,
    DESIGN_LOGIN_COMMAND: '/design-login',
    debug: vi.fn(), inflightMarker: { noteTurnEnd: vi.fn() }, journalConvoIdFor: vi.fn(),
    journalActivity: vi.fn(), journalSessionState: vi.fn(), isIdleReadyScreen,
    isLoginSelectPrompt, promptButtons, promptCardQuestion, INCOMPLETE_PROMPT_NOTICE,
  });
  vm.runInContext([
    'startResumeReadyWatcher', 'dropParkedLoginFor', 'handleUnclassifiedPrompt',
    'maybeResolveInteractivePrompt',
  ].map(sourceOf).concat('async ' + sourceOf('handleInteractivePrompt')).join('\n'), context);
  // Exercise the real detector, resume watcher, and chat renderers without
  // loading the bridge process or spawning Claude.
  iv.on('prompt', (prompt) => {
    session.pendingInteractivePrompt = prompt;
    session.pendingUnclassifiedPrompt = false;
    context.dropParkedLoginFor(session, prompt);
    void context.handleInteractivePrompt(session, prompt);
  });
  iv.on('unclassified-prompt', (update) => context.handleUnclassifiedPrompt(session, update));
  context.startResumeReadyWatcher(session);
  return { iv, session, feed, writes, context };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('shows the sign-in buttons when the resumed chat quotes a menu', async () => {
  const { feed, session, writes } = harness();
  feed(resumed);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(session.sendCallback).not.toHaveBeenCalledWith(INCOMPLETE_PROMPT_NOTICE);
  expect(writes).toEqual(['\x1b[200~/login\x1b[201~', '\r']);
  expect(session.sendButtonMessage).toHaveBeenCalledTimes(1);
  const [question, buttons] = session.sendButtonMessage.mock.calls[0];
  expect(question).toMatch(/^Login Claude Code can be used with your Claude subscription/);
  expect(buttons.map(({ label }) => label)).toEqual([
    'Claude account with subscription', 'Anthropic Console account', '3rd-party platform',
  ]);
});

it('shows the sign-in question in !screen, not the old conversation', async () => {
  const { iv, feed } = harness();
  feed(resumed);
  await vi.advanceTimersByTimeAsync(3_000);
  const screen = runScreenCommand(classifyScreenCommand('!screen'), {
    terminal: { capture: () => iv.captureScreen() }, owner: true, seen: {}, send: vi.fn(),
  });
  await vi.advanceTimersByTimeAsync(50);
  const reply = await screen;
  expect(reply).toContain('Select login method:');
  expect(reply).toContain('3. 3rd-party platform');
});

const RULE = '─'.repeat(120);
const question = clear + 'Which bed do you want?\r\n❯ 1. Raised beds\r\n  2. Containers\r\n\r\n';
const box = `${RULE}\r\n❯ \r\n${RULE}\r\n? for shortcuts\x1b[6;3H`;

it('posts a question only while the input box is closed', async () => {
  const asked = harness();
  asked.feed(question);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(asked.session.pendingInteractivePrompt.options).toHaveLength(2);
  expect(asked.session.sendButtonMessage).toHaveBeenCalledTimes(1);
  expect(asked.writes).toEqual([]);
  const quoted = harness();
  quoted.feed(question + box);
  await vi.advanceTimersByTimeAsync(600);
  expect(quoted.session.pendingInteractivePrompt).toBeUndefined();
  expect(quoted.session.pendingUnclassifiedPrompt).toBeUndefined();
  expect(quoted.session.sendButtonMessage).not.toHaveBeenCalled();
});

it('still blocks replies to a menu whose question is missing', async () => {
  const { feed, session, writes, context } = harness();
  feed(clear + '❯ 1. Proceed\r\n  2. Cancel');
  await vi.advanceTimersByTimeAsync(3_000);
  expect(session.pendingInteractivePrompt.questionComplete).toBe(false);
  expect(session.sendCallback).toHaveBeenCalledWith(INCOMPLETE_PROMPT_NOTICE);
  expect(context.maybeResolveInteractivePrompt(session, '1')).toBe('refused');
  expect(writes).toEqual([]);
});

it.each([
  ['it could not read', resumed.slice(0, resumed.indexOf('◐ medium')), resumed.slice(resumed.indexOf('◐ medium'))],
  ['it posted as a question', question, box],
])('goes on when the input box is drawn after a quoted menu %s', async (_, quoted, rest) => {
  const { feed, session, writes } = harness();
  feed(quoted);
  await vi.advanceTimersByTimeAsync(600);
  expect(!!session.pendingUnclassifiedPrompt || !!session.pendingInteractivePrompt).toBe(true);
  session.sendButtonMessage.mockClear();
  feed(rest);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(writes).toEqual(['\x1b[200~/login\x1b[201~', '\r']);
  expect(session.sendButtonMessage).toHaveBeenCalledTimes(1);
  expect(session.pendingInteractivePrompt.questionComplete).toBe(true);
  expect(session.pendingInteractivePrompt.options).toHaveLength(3);
});

it('does not type the waiting /login while Claude is still working', async () => {
  const { feed, writes } = harness();
  feed(question + box.replace('? for shortcuts', '⏵⏵ auto mode on · esc to interrupt'));
  await vi.advanceTimersByTimeAsync(3_000);
  expect(writes).toEqual([]);
});

it('does not type the waiting /login into a menu it cannot read', async () => {
  const { feed, session, writes } = harness();
  feed('? for shortcuts\r\n' + clear + '❯ 1. Proceed');
  await vi.advanceTimersByTimeAsync(3_000);
  expect(session.pendingUnclassifiedPrompt).toBe(true);
  expect(session.sendCallback).toHaveBeenCalledWith(INCOMPLETE_PROMPT_NOTICE);
  expect(writes).toEqual([]);
});

it('still types the waiting /login after a quoted menu without the terminal emulator', async () => {
  const { iv, feed, session, writes } = harness();
  iv.screen = new TerminalScreen({ TerminalImpl: null });
  feed(resumed);
  await vi.advanceTimersByTimeAsync(600);
  expect(session.pendingUnclassifiedPrompt).toBe(true);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(writes).toEqual(['\x1b[200~/login\x1b[201~', '\r']);
});

it('sees that Esc closed a prompt when the chat above quotes a menu', async () => {
  const { iv, feed } = harness();
  feed(clear + 'Which one?\r\n❯ 1. First\r\n  2. Second');
  await vi.advanceTimersByTimeAsync(600);
  const dismissed = vi.fn();
  iv.detector.cancelPendingPrompt(dismissed);
  feed(resumed);
  await vi.advanceTimersByTimeAsync(600);
  expect(dismissed).toHaveBeenCalledTimes(1);
});

it.each([
  ['an empty box', `${RULE}\r\n❯ \r\n${RULE}\r\n? for shortcuts\x1b[2;3H`, true],
  ['a box with a draft and a titled rule', `${RULE.slice(0, 90)} garden ──\r\n❯ hello\r\n${RULE}\x1b[2;8H`, true],
  ['the cursor outside the box', `${RULE}\r\n❯ \r\n${RULE}\r\n? for shortcuts`, false],
  ['a selected option between rules', `${RULE}\r\n❯ 5. Chat about this\r\n${RULE}\x1b[2;3H`, false],
  ['a quoted row without rules', 'text\r\n❯ \r\ntext\x1b[2;3H', false],
])('tells whether the input box is open: %s', async (_, drawn, open) => {
  const { iv, feed } = harness();
  feed(clear + drawn);
  expect(iv.screen.inputBoxOpen).toBe(false); // not parsed yet
  await vi.advanceTimersByTimeAsync(50);
  expect(iv.screen.inputBoxOpen).toBe(open);
});
