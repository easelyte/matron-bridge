import { describe, it, expect } from 'vitest';
import {
  classifyScreenCommand, describeKeys, runScreenCommand, typedByOwner,
  KEYS_USAGE, TYPE_USAGE, NOT_OWNER_NOTICE, NO_TERMINAL_NOTICE, SCREEN_CHANGED_NOTICE, SCREEN_UNAVAILABLE_NOTICE,
  STILL_RUNNING_NOTICE, SESSION_ENDED_NOTICE,
  MAX_KEYS,
} from '../lib/screen-commands.js';
import { keystroke } from '../lib/pty-input.js';

describe('classifyScreenCommand', () => {
  it('knows the three commands, whatever their case', () => {
    expect(classifyScreenCommand('!screen')).toEqual({ kind: 'screen' });
    expect(classifyScreenCommand('  !Screen ')).toEqual({ kind: 'screen' });
    expect(classifyScreenCommand('!keys Down down ENTER')).toEqual({ kind: 'keys', keys: ['down', 'down', 'enter'] });
    expect(classifyScreenCommand('!type hello  world')).toEqual({ kind: 'type', text: 'hello  world' });
  });

  it('takes key aliases and single characters', () => {
    expect(classifyScreenCommand('!keys escape return shift+tab space 1 y Y').keys)
      .toEqual(['esc', 'enter', 'shift-tab', 'space', '1', 'y', 'Y']);
  });

  it('every key it accepts is one the terminal input knows', () => {
    const { keys } = classifyScreenCommand('!keys enter esc up down left right tab shift-tab space backspace 1 y');
    for (const key of keys) expect(() => keystroke(key)).not.toThrow();
  });

  it('answers with usage for keys it does not know, or none, or too many', () => {
    expect(classifyScreenCommand('!keys')).toEqual({ kind: 'usage', message: KEYS_USAGE });
    expect(classifyScreenCommand('!keys ctrl-c')).toEqual({ kind: 'usage', message: KEYS_USAGE });
    expect(classifyScreenCommand('!keys down\x1b[A')).toEqual({ kind: 'usage', message: KEYS_USAGE });
    expect(classifyScreenCommand(`!keys ${'down '.repeat(MAX_KEYS + 1)}`)).toEqual({ kind: 'usage', message: KEYS_USAGE });
    expect(classifyScreenCommand('!type')).toEqual({ kind: 'usage', message: TYPE_USAGE });
  });

  it('leaves everything else alone', () => {
    for (const text of ['screen', '/screen', '!screenshot', '!esc', 'please !screen', '', null]) {
      expect(classifyScreenCommand(text)).toBeNull();
    }
  });
});

describe('describeKeys', () => {
  it('names keys and never repeats a typed character', () => {
    expect(describeKeys(['down', 'enter', 'x', 'shift-tab'])).toBe('Down, Enter, a character, Shift+Tab');
  });
});

describe('typedByOwner', () => {
  const mine = { kind: 'user_message', ref: 'c:1' };
  it('is true only for the user\'s own message', () => {
    expect(typedByOwner({ causes: [mine] })).toBe(true);
    expect(typedByOwner({ causes: [mine], bridgeOrigin: true })).toBe(false);
    expect(typedByOwner({ causes: null })).toBe(false);
    expect(typedByOwner({ causes: [] })).toBe(false);
    expect(typedByOwner({ causes: [mine, { kind: 'room_message' }] })).toBe(false);
    expect(typedByOwner({ causes: [{ kind: 'reminder' }] })).toBe(false);
  });
});

// A terminal whose screen is `rows`; pressing or typing appends to `log`
// and puts `next` on the screen.
function fakeTerminal({ rows = ['Pick:', '❯ 1. Yes', '  2. No'], next = ['done'], refusal = '', alive = true } = {}) {
  const t = {
    rows, log: [],
    capture: async () => t.rows,
    refusal: (keys) => { t.log.push(['refusal?', keys]); return refusal; },
    pressKeys: async (keys) => { if (!alive) return false; t.log.push(['keys', keys]); t.rows = next; return true; },
    typeText: async (text) => { if (!alive) return false; t.log.push(['type', text]); t.rows = next; return true; },
  };
  return t;
}
const acted = (t) => t.log.filter(([what]) => what !== 'refusal?');
const run = (text, opts) => runScreenCommand(classifyScreenCommand(text), {
  owner: true, seen: { value: null }, send: async () => {}, ...opts,
});

describe('runScreenCommand', () => {
  it('shows the screen in a code block', async () => {
    const reply = await run('!screen', { terminal: fakeTerminal() });
    expect(reply).toContain('The terminal shows:');
    expect(reply).toContain('```text\nPick:\n❯ 1. Yes\n  2. No\n```');
    expect(reply).toContain('!keys');
  });

  it('refuses anyone but the user typing in the chat, and presses nothing', async () => {
    const terminal = fakeTerminal();
    for (const text of ['!screen', '!keys enter', '!type hi']) {
      expect(await run(text, { terminal, owner: false })).toBe(NOT_OWNER_NOTICE);
    }
    expect(terminal.log).toEqual([]);
  });

  it('says so when the chat has no terminal, or it cannot be read', async () => {
    expect(await run('!screen', { terminal: null })).toBe(NO_TERMINAL_NOTICE);
    expect(await run('!keys enter', { terminal: null })).toBe(NO_TERMINAL_NOTICE);
    const blind = { ...fakeTerminal(), capture: async () => null };
    expect(await run('!screen', { terminal: blind })).toBe(SCREEN_UNAVAILABLE_NOTICE);
    expect(await run('!keys enter', { terminal: blind })).toBe(SCREEN_UNAVAILABLE_NOTICE);
  });

  it('presses nothing on a screen the user has not seen, and shows it instead', async () => {
    const terminal = fakeTerminal();
    const seen = { value: null };
    const reply = await run('!keys enter', { terminal, seen });
    expect(reply).toContain(SCREEN_CHANGED_NOTICE);
    expect(reply).toContain('❯ 1. Yes');
    expect(acted(terminal)).toEqual([]);
    // Now it has been seen: the same command goes in.
    const second = await run('!keys enter', { terminal, seen });
    expect(acted(terminal)).toEqual([['keys', ['enter']]]);
    expect(second).toContain('Pressed Enter. The terminal now shows:');
    expect(second).toContain('```text\ndone\n```');
  });

  it('presses nothing when the screen changed after the user looked', async () => {
    const terminal = fakeTerminal();
    const seen = { value: null };
    await run('!screen', { terminal, seen });
    terminal.rows = ['Allow this?', '❯ 1. Yes'];
    const reply = await run('!keys enter', { terminal, seen });
    expect(reply).toContain(SCREEN_CHANGED_NOTICE);
    expect(reply).toContain('Allow this?');
    expect(acted(terminal)).toEqual([]);
  });

  it('keeps going from the screen it showed after the last keys', async () => {
    const terminal = fakeTerminal({ next: ['Step two'] });
    const seen = { value: null };
    await run('!screen', { terminal, seen });
    await run('!keys down', { terminal, seen });
    await run('!keys enter', { terminal, seen });
    expect(acted(terminal)).toEqual([['keys', ['down']], ['keys', ['enter']]]);
  });

  it('passes on why nothing may be typed now', async () => {
    const terminal = fakeTerminal({ refusal: 'Answer the permission card first.' });
    const seen = { value: null };
    await run('!screen', { terminal, seen });
    expect(await run('!keys enter', { terminal, seen })).toBe('Answer the permission card first.');
    expect(await run('!type hi', { terminal, seen })).toBe('Answer the permission card first.');
    expect(terminal.log).toEqual([['refusal?', ['enter']], ['refusal?', null]]);
  });

  it('types text without repeating it, and lets Enter follow', async () => {
    const secret = 'correct horse battery';
    const terminal = fakeTerminal({ next: ['Paste code here', `> ${secret}`] });
    const seen = { value: null };
    await run('!screen', { terminal, seen });
    const reply = await run(`!type ${secret}`, { terminal, seen });
    expect(acted(terminal)).toEqual([['type', secret]]);
    expect(reply).not.toContain(secret);
    expect(reply).not.toContain('Paste code here');
    expect(reply).toContain('Typed 21 characters');
    terminal.log.length = 0;
    await run('!keys enter', { terminal, seen });
    expect(acted(terminal)).toEqual([['keys', ['enter']]]);
  });

  it('says when the session ended before anything went in', async () => {
    const terminal = fakeTerminal({ alive: false });
    const seen = { value: null };
    await run('!screen', { terminal, seen });
    expect(await run('!keys enter', { terminal, seen })).toMatch(/Nothing was pressed/);
    expect(await run('!type hi', { terminal, seen })).toMatch(/Nothing was typed/);
  });

  it('counts a screen as seen only once its reply has been sent', async () => {
    const terminal = fakeTerminal();
    const seen = { value: null };
    // The reply could not be sent: nothing is recorded.
    const send = async () => { throw new Error('offline'); };
    await expect(run('!screen', { terminal, seen, send })).rejects.toThrow('offline');
    expect(seen.value).toBeNull();
    expect(seen.busy).toBe(false);
    expect(await run('!keys enter', { terminal, seen })).toContain(SCREEN_CHANGED_NOTICE);
    expect(acted(terminal)).toEqual([]);
  });

  it('holds the next command back until the reply has been sent', async () => {
    const terminal = fakeTerminal();
    const seen = { value: null };
    let sent;
    const first = run('!screen', { terminal, seen, send: () => new Promise((r) => { sent = r; }) });
    await new Promise((r) => setTimeout(r, 0));
    expect(await run('!keys enter', { terminal, seen })).toBe(STILL_RUNNING_NOTICE);
    expect(seen.value).toBeNull();
    sent();
    await first;
    await run('!keys enter', { terminal, seen });
    expect(acted(terminal)).toEqual([['keys', ['enter']]]);
  });

  it('runs one at a time: a second command sent before the first reply does nothing', async () => {
    const terminal = fakeTerminal({ next: ['Allow this?', '❯ 1. Yes'] });
    const seen = { value: null };
    await run('!screen', { terminal, seen });
    let release;
    const press = terminal.pressKeys;
    terminal.pressKeys = async (keys) => { await new Promise((r) => { release = r; }); return press(keys); };
    const first = run('!keys enter', { terminal, seen });
    await new Promise((r) => setTimeout(r, 0));
    for (const text of ['!keys enter', '!type y', '!screen']) {
      expect(await run(text, { terminal, seen })).toBe(STILL_RUNNING_NOTICE);
    }
    release();
    expect(await first).toContain('Allow this?');
    expect(acted(terminal)).toEqual([['keys', ['enter']]]);
    // And it is free again afterwards, also after a command that threw.
    terminal.capture = async () => { throw new Error('boom'); };
    await expect(run('!screen', { terminal, seen })).rejects.toThrow('boom');
    expect(seen.busy).toBe(false);
  });

  it('says what came up when nothing went in, not that the session ended', async () => {
    const terminal = fakeTerminal();
    const seen = { value: null };
    await run('!screen', { terminal, seen });
    // A permission dialog appears between the look and the keys.
    let asked = 0;
    terminal.refusal = () => (asked++ ? 'Answer the permission card first.' : '');
    terminal.pressKeys = async () => false;
    expect(await run('!keys enter', { terminal, seen })).toBe('Answer the permission card first.');
  });

  it('says the session ended when keys ended it, not that the emulator is missing', async () => {
    const terminal = fakeTerminal();
    const seen = { value: null };
    await run('!screen', { terminal, seen });
    // "No, exit": Claude quits on the Enter.
    let alive = true;
    terminal.alive = () => alive;
    terminal.pressKeys = async () => { alive = false; terminal.capture = async () => null; return true; };
    expect(await run('!keys enter', { terminal, seen })).toBe(`Pressed Enter. ${SESSION_ENDED_NOTICE}`);
    expect(await run('!screen', { terminal, seen })).toBe(SESSION_ENDED_NOTICE);
  });

  it('answers a malformed command with its usage', async () => {
    expect(await run('!keys nonsense', { terminal: fakeTerminal() })).toBe(KEYS_USAGE);
  });
});
