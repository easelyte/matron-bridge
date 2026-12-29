// The user's own keys in an interactive session's terminal (!screen, !keys,
// !type), and the redraw that lets an Esc be confirmed.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { InteractiveSession } from '../lib/interactive-session.js';
import { cancelInteractivePrompt, ESC_REDRAW_MS, INCOMPLETE_PROMPT_NOTICE } from '../lib/prompt-buttons.js';

const IDLE = '\x1b[2J\x1b[HReady\r\n? for shortcuts';
const MENU = '\x1b[2J\x1b[HPick a colour:\r\n❯ 1. Red\r\n  2. Blue\r\n';

// A terminal whose Claude draws `claude.screen`, its whole screen, after a
// new terminal size, and `claude.onKey(key)` (raw output, or nothing) on a key.
function makeTerminal() {
  const writes = [];
  const tail = new EventEmitter();
  tail.stop = () => Promise.resolve();
  let feed;
  const claude = { screen: null, onKey: () => null };
  const pty = {
    cols: 120, rows: 40,
    resize: vi.fn((cols) => { if (claude.screen && cols === 120) setTimeout(() => feed(claude.screen), 10); }),
    onData(cb) { feed = cb; }, onExit() {},
    write(d) {
      writes.push(d);
      const drawn = claude.onKey(d);
      if (drawn) setTimeout(() => feed(drawn), 10);
    },
  };
  const iv = new InteractiveSession({ roomId: 'room', workdir: '/tmp', sessionId: 'session', ptyHandle: pty, tail });
  const draw = async (out) => { feed(out); await vi.advanceTimersByTimeAsync(350); };
  return { iv, writes, draw, pty, claude };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('captureScreen', () => {
  it('reads the whole screen, also one Claude drew only in part', async () => {
    const { iv, draw } = makeTerminal();
    await draw(MENU);
    // The cursor moves down: Claude redraws the two rows it touched.
    await draw('\x1b[2;1H\x1b[2K  1. Red\r\n\x1b[2K❯ 2. Blue');
    // The emulator parses on a timer of its own.
    const capture = iv.captureScreen();
    await vi.advanceTimersByTimeAsync(50);
    const rows = await capture;
    expect(rows.slice(0, 3)).toEqual(['Pick a colour:', '  1. Red', '❯ 2. Blue']);
  });

  it('follows a redraw, which changes the size of the terminal twice', async () => {
    const { iv, draw, pty } = makeTerminal();
    await draw(MENU);
    const resized = vi.spyOn(iv.screen, 'resize');
    iv.redraw();
    await vi.advanceTimersByTimeAsync(100);
    expect(pty.resize.mock.calls).toEqual([[119, 40], [120, 40]]);
    expect(resized.mock.calls).toEqual([[119, 40], [120, 40]]);
  });
});

describe('pressKeysManually', () => {
  it('presses the keys one after another, never in one write', async () => {
    const { iv, writes, draw } = makeTerminal();
    await draw(MENU);
    const pressed = iv.pressKeysManually(['esc', 'down', 'enter']);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pressed).toBe(true);
    expect(writes).toEqual(['\x1b', '\x1b[B', '\r']);
  });

  it('then has Claude draw its screen again, and reports the prompt on it', async () => {
    const { iv, draw, claude, pty } = makeTerminal();
    await draw(MENU);
    const prompts = [];
    iv.on('prompt', (p) => prompts.push(p.question));
    claude.screen = '\x1b[2J\x1b[HAre you sure?\r\n❯ 1. Yes\r\n  2. No\r\n';
    const order = [];
    pty.resize.mockImplementationOnce((cols) => { order.push(`resize ${cols}`); });
    const pressed = iv.pressKeysManually(['enter'], { beforeReread: () => order.push('before reread') });
    await vi.advanceTimersByTimeAsync(10_000);
    await pressed;
    expect(order).toEqual(['before reread', 'resize 119']);
    expect(prompts.at(-1)).toBe('Are you sure?');
  });

  it('unblocks a prompt read only in part, once the screen is idle again', async () => {
    const { iv, draw, claude } = makeTerminal();
    await draw(MENU);
    iv.detector.promptIncomplete = true;
    iv.detector.cancelPendingPrompt(() => {});
    claude.screen = IDLE;
    const pressed = iv.pressKeysManually(['1']);
    await vi.advanceTimersByTimeAsync(10_000);
    await pressed;
    expect(iv.detector.cancelling).toBe(false);
    expect(iv.detector.promptIncomplete).toBe(false);
  });

  it('presses nothing while a permission dialog may be up, except Esc', async () => {
    const { iv, writes, draw } = makeTerminal();
    await draw(MENU);
    iv.inputGuard = () => true;
    expect(iv.manualInputRefusal(['enter'])).toBe('permission');
    expect(iv.manualInputRefusal(null)).toBe('permission');
    expect(iv.manualInputRefusal(['esc'])).toBe('');
    expect(await iv.pressKeysManually(['enter'])).toBe(false);
    expect(await iv.typeManually('yes')).toBe(false);
    expect(writes).toEqual([]);
  });

  it('presses nothing while an answer of the bridge\'s is still going in', async () => {
    const { iv, writes, draw } = makeTerminal();
    await draw(IDLE);
    iv.sendText('hello');
    expect(iv.manualInputRefusal(['enter'])).toBe('answering');
    expect(await iv.pressKeysManually(['enter'])).toBe(false);
    expect(writes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(iv.manualInputRefusal(['enter'])).toBe('');
  });

  it('leaves text whose Enter was held back to !enter, which records it; Esc may drop it', async () => {
    const { iv, writes, draw } = makeTerminal();
    await draw(IDLE);
    iv._withheldAnswerEnd = () => {};
    expect(iv.manualInputRefusal(['enter'])).toBe('withheld');
    expect(iv.manualInputRefusal(null)).toBe('withheld');
    expect(iv.manualInputRefusal(['esc'])).toBe('');
    expect(await iv.pressKeysManually(['enter'])).toBe(false);
    expect(writes).toEqual([]);
  });

  it('presses nothing in a session that has ended', async () => {
    const { iv, writes } = makeTerminal();
    iv.alive = false;
    expect(await iv.pressKeysManually(['enter'])).toBe(false);
    expect(await iv.typeManually('text')).toBe(false);
    expect(writes).toEqual([]);
  });
});

describe('typeManually', () => {
  it('pastes the text and presses no Enter', async () => {
    const { iv, writes, draw } = makeTerminal();
    await draw(IDLE);
    const typed = iv.typeManually('my answer');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await typed).toBe(true);
    expect(writes).toEqual(['\x1b[200~my answer\x1b[201~']);
  });

  it('cannot smuggle keys in through the text', async () => {
    const { iv, writes, draw } = makeTerminal();
    await draw(IDLE);
    const typed = iv.typeManually('a\x1b[201~\rb');
    await vi.advanceTimersByTimeAsync(10_000);
    await typed;
    expect(writes[0].slice(6, -6)).not.toMatch(/\x1b/); // eslint-disable-line no-control-regex
  });
});

describe('Esc on a prompt the bridge could not show', () => {
  it('asks Claude to draw its screen again, so an idle screen confirms it', async () => {
    const { iv, draw, claude, pty } = makeTerminal();
    await draw(MENU);
    const session = { iv, pendingInteractivePrompt: null, pendingUnclassifiedPrompt: true };
    // Esc closes the menu, and Claude draws next to nothing for it.
    claude.onKey = () => '\x1b[2K';
    claude.screen = IDLE;
    expect(cancelInteractivePrompt(session)).toBe(true);
    expect(session.pendingUnclassifiedPrompt).toBe(true);
    await vi.advanceTimersByTimeAsync(ESC_REDRAW_MS - 50);
    expect(pty.resize).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(pty.resize).toHaveBeenCalled();
    expect(session.pendingUnclassifiedPrompt).toBe(false);
    expect(iv.detector.cancelling).toBe(false);
  });

  it('stays blocked when the menu is still there after the redraw', async () => {
    const { iv, draw, claude } = makeTerminal();
    await draw(MENU);
    const session = { iv, pendingInteractivePrompt: null, pendingUnclassifiedPrompt: true };
    claude.screen = MENU;
    cancelInteractivePrompt(session);
    await vi.advanceTimersByTimeAsync(2000);
    expect(session.pendingUnclassifiedPrompt).toBe(true);
    expect(iv.detector.cancelling).toBe(true);
  });

  it('draws nothing again once the dismissal was confirmed without it', async () => {
    const { iv, draw, claude, pty } = makeTerminal();
    await draw(MENU);
    const session = { iv, pendingInteractivePrompt: null, pendingUnclassifiedPrompt: true };
    claude.onKey = () => IDLE;
    cancelInteractivePrompt(session);
    await vi.advanceTimersByTimeAsync(2000);
    expect(session.pendingUnclassifiedPrompt).toBe(false);
    expect(pty.resize).not.toHaveBeenCalled();
  });
});

describe('wiring', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const route = source.slice(source.indexOf('async function journalRouteTextToSession('));

  it('the notice for a prompt that cannot be shown names !screen', () => {
    expect(INCOMPLETE_PROMPT_NOTICE).toContain('!screen');
    expect(INCOMPLETE_PROMPT_NOTICE).toContain('!esc');
  });

  it('the commands run ahead of every other route, and only for the user\'s own message', () => {
    const at = route.indexOf('classifyScreenCommand(trimmed)');
    expect(at).toBeGreaterThan(0);
    for (const later of ['runCodexControl(session, trimmed)', 'dispatchJournalBridgeCommand(trimmed', 'maybeResolveInteractivePrompt(session, trimmed)']) {
      expect(route.indexOf(later)).toBeGreaterThan(at);
    }
    expect(route).toContain('owner: typedByOwner({ bridgeOrigin, causes })');
  });

  it('keys stay behind the permission card and an answer on its way in', () => {
    const terminal = source.slice(source.indexOf('function screenTerminalFor('), source.indexOf('async function journalRouteTextToSession('));
    expect(terminal).toContain('permissionDialogNotice(session)');
    expect(terminal).toContain('ANSWER_GOING_IN_NOTICE');
    expect(terminal).toContain('session.pendingUnclassifiedPrompt = false');
    expect(terminal).toContain('TEXT_AWAITS_ENTER_NOTICE');
  });

  it('the reply is sent from inside the command, which holds the next one back meanwhile', () => {
    expect(route).toContain('send: (reply) => journalSessionCommandCtx(session).sendReply(reply),');
  });
});
