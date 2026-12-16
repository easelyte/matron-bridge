import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TranscriptTail } from '../lib/transcript-tail.js';
import { assistant, publicationHarness } from './helpers/claude-publication-harness.js';

const text = 'The check passed. token="fixture-private-value"';
const assertReply = h => {
  expect(h.messages.join('\n')).toContain('The check passed.');
  expect(h.messages.join('\n')).toContain('[REDACTED');
  expect(JSON.stringify([h.messages, h.history, h.streams])).not.toContain('fixture-private-value');
  expect(h.messages.join('\n')).not.toContain('withheld');
};

describe('complete Claude assistant blocks', () => {
  it('publishes an interactive transcript block even when stop_reason is null', () => {
    const h = publicationHarness({ interactive: true });
    h.event(assistant(text));
    assertReply(h);
    h.flush(); // The Stop hook must not publish the reply twice.
    expect(h.messages).toHaveLength(1);
  });

  it('publishes the print-mode result without inheriting a partial flag', () => {
    const h = publicationHarness();
    h.event(assistant(text));
    h.event({ type: 'result', result: text });
    assertReply(h);
    expect(h.messages).toHaveLength(1);
  });

  it.each([false, true])('preserves commentary before a separate tool block (interactive=%s)', interactive => {
    const h = publicationHarness({ interactive });
    h.event(assistant(text));
    h.event({ type: 'assistant', message: { id: 'message-a', stop_reason: null,
      content: [{ type: 'tool_use', id: 'tool-a', name: 'Read', input: { file_path: '/fixture/readme' } }],
    } });
    assertReply(h);
    h.event(assistant('All done.', 'message-b'));
    if (!interactive) h.event({ type: 'result', result: 'All done.' });
    expect(h.messages.at(-1)).toBe('All done.');
  });

  it('keeps distinct complete text blocks that share an API message id', () => {
    const h = publicationHarness();
    h.event(assistant('First complete block.'));
    h.event(assistant('Second complete block.'));
    h.event({ type: 'result', result: 'Second complete block.' });
    expect(h.messages).toEqual(['First complete block.', 'Second complete block.']);
  });

  it('does not carry completion state across turns with queued messages', () => {
    const h = publicationHarness();
    h.session.queuedMessages = [{ text: 'Check again.' }];
    for (let n = 0; n < 2; n++) {
      h.event(assistant(`Reply ${n}.`, `message-${n}`));
      h.event({ type: 'result', result: `Reply ${n}.` });
    }
    expect(h.messages).toEqual(['Reply 0.', 'Reply 1.']);
  });

  it('does not attach an abort flag to text discarded while a question is open', () => {
    const h = publicationHarness();
    h.session.waitingForAnswer = 'text-reply';
    h.event({ ...assistant('Discarded interrupted text.'), aborted: true });
    h.session.waitingForAnswer = null;
    h.event({ type: 'result', result: text });
    assertReply(h);
  });

  it('does not publish raw text deltas when a stream is interrupted', () => {
    const h = publicationHarness();
    h.event({ type: 'stream_event', event: { type: 'content_block_delta', index: 0,
      delta: { type: 'text_delta', text: 'token="fixture-private-value' },
    } });
    h.event({ type: 'stream_event', event: { type: 'message_stop' } });
    h.event({ type: 'result', is_error: true });
    expect(h.messages).toEqual([]);
    expect(h.history).toEqual([]);
    expect(h.streams).toEqual([]);
  });

  it.each([
    { interactive: false, flag: 'aborted' },
    { interactive: false, flag: 'isAbortedMidStream' },
    { interactive: true, flag: 'aborted' },
    { interactive: true, flag: 'isAbortedMidStream' },
  ])('withholds explicitly aborted assistant text and a repeated result: %j', ({ interactive, flag }) => {
    const h = publicationHarness({ interactive });
    const cut = '-----BEGIN PRIVATE KEY-----\nfixture-private-value';
    h.event({ ...assistant(cut), [flag]: true });
    h.event({ type: 'result', result: cut, is_error: true });
    expect(h.messages).toEqual(['[Output withheld: incomplete assistant message]']);
    expect(JSON.stringify([h.messages, h.history, h.streams])).not.toContain('fixture-private-value');
    h.event(assistant(text, 'recovered-message'));
    if (!interactive) h.event({ type: 'result', result: text });
    expect(h.messages.at(-1)).toContain('The check passed.');
    expect(h.messages.at(-1)).toContain('[REDACTED');
    expect(h.messages.at(-1)).not.toContain('fixture-private-value');
  });

  it('publishes only after a transcript JSON record is complete', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'claude-completion-'));
    const file = path.join(dir, 'transcript.jsonl');
    const row = JSON.stringify(assistant(text));
    const cut = row.indexOf('private-value') + 3;
    writeFileSync(file, row.slice(0, cut));
    const tail = new TranscriptTail(file, { readFromStart: true });
    const h = publicationHarness({ interactive: true });
    tail.on('event', h.event);
    try {
      await tail.start();
      expect(h.messages).toEqual([]);
      appendFileSync(file, row.slice(cut));
      await tail.drain({ windowMs: 0 });
      assertReply(h);
    } finally {
      await tail.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
