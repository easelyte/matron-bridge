import { describe, it, expect } from 'vitest';
import { TerminalScreen, screenBlock, screenFingerprint, screenTextForChat } from '../lib/terminal-screen.js';

describe('TerminalScreen', () => {
  it('holds what the terminal shows, however it was drawn', async () => {
    const screen = new TerminalScreen({ cols: 40, rows: 6 });
    // A menu drawn top down, then its cursor moved by redrawing two rows only.
    screen.write('Pick one:\r\n❯ 1. First\r\n  2. Second\r\n');
    screen.write('\x1b[2A\x1b[2K  1. First\r\n\x1b[2K❯ 2. Second\r\n');
    const rows = await screen.rows();
    expect(rows).toHaveLength(6);
    expect(rows.slice(0, 3)).toEqual(['Pick one:', '  1. First', '❯ 2. Second']);
  });

  it('follows the size of the terminal', async () => {
    const screen = new TerminalScreen({ cols: 10, rows: 3 });
    screen.resize(20, 4);
    screen.write('0123456789abcdef');
    const rows = await screen.rows();
    expect(rows).toHaveLength(4);
    expect(rows[0]).toBe('0123456789abcdef');
  });

  it('reads nothing without an emulator, and after it is disposed of', async () => {
    const none = new TerminalScreen({ TerminalImpl: null });
    expect(none.available).toBe(false);
    none.write('text');
    expect(await none.rows()).toBeNull();
    const screen = new TerminalScreen();
    screen.dispose();
    expect(await screen.rows()).toBeNull();
  });
});

describe('screenTextForChat', () => {
  it('drops blank rows above and below, and trailing spaces', () => {
    expect(screenTextForChat(['', '  ', ' Login   ', '', ' esc to cancel', '', ''])).toBe(' Login\n\n esc to cancel');
  });

  it('shortens a rule as wide as the terminal', () => {
    expect(screenTextForChat(['─'.repeat(120)])).toBe('─'.repeat(40));
    expect(screenTextForChat(['a ' + '─'.repeat(60)])).toBe('a ' + '─'.repeat(60));
  });

  it('leaves out a row that looks like it holds a secret', () => {
    const text = screenTextForChat(['Created', `ghp_${'a'.repeat(36)}`, 'done']);
    expect(text).toBe('Created\n[row hidden: it looks like it holds a secret]\ndone');
  });
});

describe('screenTextForChat, harder cases', () => {
  it('leaves out both halves of a secret the terminal width cut in two, and its rest', () => {
    const token = `ghp_${'a1B2'.repeat(20)}`;
    const text = screenTextForChat(['export TOKEN=' + token.slice(0, 20), token.slice(20, 60), token.slice(60), 'next command']);
    expect(text).not.toContain('a1B2');
    expect(text.split('\n').at(-1)).toBe('next command');
  });

  it('leaves out the rest of a secret whose first row gives it away alone', () => {
    const token = `ghp_${'a1B2'.repeat(20)}`;
    const text = screenTextForChat([token.slice(0, 60), token.slice(60), 'next command']);
    expect(text).not.toContain('a1B2');
    expect(text.split('\n').at(-1)).toBe('next command');
  });

  it('keeps ordinary rows that only sit next to each other', () => {
    const rows = ['  1. Claude account with subscription', '  2. Anthropic Console account', '', '  esc to cancel'];
    expect(screenTextForChat(rows)).toBe(rows.join('\n'));
  });

  it('removes marks that change the direction of text', () => {
    expect(screenTextForChat(['rm \u202Egnp.exe'])).toBe('rm gnp.exe');
  });
});

describe('TerminalScreen and a session that ends', () => {
  it('a capture waiting on the emulator ends with nothing when it is disposed of', async () => {
    const waiting = [];
    class Slow {
      constructor() { this.rows = 2; this.buffer = { active: { baseY: 0, getLine: () => null } }; }
      write(_data, done) { if (done) waiting.push(done); }
      dispose() {}
    }
    const screen = new TerminalScreen({ TerminalImpl: Slow });
    const rows = screen.rows();
    screen.dispose();
    expect(await rows).toBeNull();
    expect(waiting).toHaveLength(1);
  });
});

describe('screenBlock', () => {
  it('fences the capture past any backticks on the screen', () => {
    expect(screenBlock(['run ```this```'])).toBe('````text\nrun ```this```\n````');
    expect(screenBlock(['plain'])).toBe('```text\nplain\n```');
  });

  it('says so when the terminal is blank', () => {
    expect(screenBlock(['', ''])).toBe('(the terminal is blank)');
  });
});

describe('screenFingerprint', () => {
  it('changes with what is on the screen, not with trailing spaces', () => {
    expect(screenFingerprint(['a', 'b  '])).toBe(screenFingerprint(['a', 'b']));
    expect(screenFingerprint(['a', 'b'])).not.toBe(screenFingerprint(['a', 'c']));
  });
});
