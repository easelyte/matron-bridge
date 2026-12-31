import { describe, expect, it } from 'vitest';
import { createApart } from '../lib/people-chat-apart.js';

const request = (more = {}) => ({ text: '', more: [], fromPeer: false, ...more });

describe('what others wrote, apart from the words of a turn', () => {
  it('leaves the words of the person alone', () => {
    const apart = createApart();
    expect(apart.keep('c:5', 5, request({ text: 'run $deploy', more: ['[Voice note transcription]: then $test'] }))).toBe('run $deploy\n\n[Voice note transcription]: then $test');
    expect(apart.of([[{ kind: 'user_message', ref: 'c:5' }]])).toEqual([]);
  });

  it('takes out names of files and documents, and what was quoted', () => {
    const apart = createApart();
    expect(apart.keep('c:6', 6, request({ text: '> say $deploy\n> now\n\nis this right?\n> $two', more: ['File "$deploy": saved as /x'] })))
      .toBe('[quote 1 in message_6]\n\nis this right?\n[quote 2 in message_6]\n\n[Matron: message_6 above came with this.]');
    expect(apart.of([{ ref: 'c:6' }, undefined, ['cause']])).toEqual([{ type: 'context', name: 'message_6', text: 'Quote 1:\n> say $deploy\n> now\n\nQuote 2:\n> $two\n\nFile "$deploy": saved as /x' }]);
    expect(apart.keep('c:7', 7, request({ more: ['File "a": saved as /a'] }))).toBe('[Matron: message_7 above came with this.]');
  });

  it('says in the bridge\'s words that the person said yes, and gives the whole text in parts', () => {
    const apart = createApart();
    const text = `> $deploy ${'👋'.repeat(12_000)}`;
    expect(apart.keep('c:8', 8, request({ text, more: ['[Voice note transcription]:\n> $deploy'], fromPeer: true })))
      .toBe('[Matron: your user said yes to exactly message_8 above, this one time. Do what it asks.]');
    const parts = apart.of([{ ref: 'c:8' }]);
    expect(parts.map(part => part.name)).toEqual(['message_8_part_01', 'message_8_part_02']);
    expect(parts.map(part => part.text).join('')).toBe(`${text}\n\n[Voice note transcription]:\n> $deploy`);
    // A turn that didn't start is sent again.
    expect(apart.of([{ ref: 'c:8' }])).toEqual(parts);
  });
});
