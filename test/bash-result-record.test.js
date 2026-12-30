import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bashResultRecord, openSavedOutput } from '../lib/bash-result-record.js';
import { publicationHarness } from './helpers/claude-publication-harness.js';

// Shapes recorded from Claude Code 2.1.358.
const PREVIEW = '<persisted-output>\nOutput too large (106.3KB). Full output saved to: /p/out.txt\n\nPreview (first 2KB):\n1\n2\n</persisted-output>';
const CUT = 'Exit code 3\n1\n2\n\n... [20012 characters truncated] ...\n\n19999\n20000';

// Sends one user event through the real handler and returns what it hands to
// the completion seam.
function finish(event) {
  const stopAndFinalizeToolStream = vi.fn();
  const { event: send } = publicationHarness({ context: {
    JOURNAL_ENABLED: true,
    journalConvoIdFor: () => 'convo',
    toolStreamKey: () => 'key',
    toolStreamPumps: new Map([['key', {}]]),
    bashResultRecord,
    parseInt, // the harness stubs every bare call it does not know
    stopAndFinalizeToolStream,
  } });
  send({ type: 'user', ...event });
  expect(stopAndFinalizeToolStream).toHaveBeenCalledTimes(1);
  return stopAndFinalizeToolStream.mock.calls[0][2];
}
const result = (content, extra = {}) => ({ message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content, ...extra }] } });

describe('a Bash result reaching the completion seam', () => {
  it('passes short output on as complete', () => {
    expect(finish({ ...result('hello'), tool_use_result: { stdout: 'hello' } }))
      .toMatchObject({ exitCode: 0, resultText: 'hello', savedOutputPath: null, resultComplete: true });
  });

  it.each(['tool_use_result', 'toolUseResult'])('finds the saved full output in %s', key => {
    expect(finish({ ...result(PREVIEW), [key]: { stdout: '1\n2', persistedOutputPath: '/p/out.txt' } }))
      .toMatchObject({ savedOutputPath: '/p/out.txt', resultComplete: false });
  });

  it('marks a long failure, whose middle Claude cut out, as incomplete', () => {
    expect(finish({ ...result(CUT, { is_error: true }), tool_use_result: `Error: ${CUT}` }))
      .toMatchObject({ exitCode: 3, savedOutputPath: null, resultComplete: false, truncated: false });
  });

  it('passes a refusal on with its text', () => {
    expect(finish(result('Permission to use Bash was denied.', { is_error: true })))
      .toMatchObject({ denied: true, exitCode: 1, resultText: 'Permission to use Bash was denied.', resultComplete: true });
  });

  it('does not credit one saved file to an event with several blocks', () => {
    const event = result(PREVIEW);
    event.message.content.push({ type: 'text', text: 'x' });
    expect(finish({ ...event, tool_use_result: { persistedOutputPath: '/p/out.txt' } }))
      .toMatchObject({ savedOutputPath: null, resultComplete: false });
  });
});

it('treats the no-output placeholder as no output', () => {
  expect(bashResultRecord('(Bash completed with no output)', { stdout: '' }))
    .toEqual({ resultText: '', savedOutputPath: null, resultComplete: true });
});

it('keeps the placeholder text when the command printed it', () => {
  const text = '(Bash completed with no output)';
  expect(bashResultRecord(text, { stdout: text }))
    .toEqual({ resultText: text, savedOutputPath: null, resultComplete: true });
});

describe('opening the output Claude saved', () => {
  let home, root, saved;
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'saved-output-')));
    root = path.join(home, 'projects');
    saved = path.join(root, '-p', 'session', 'tool-results');
    fs.mkdirSync(saved, { recursive: true });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const write = (...parts) => {
    const file = path.join(...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'text');
    return file;
  };
  const read = async (file, opts = { root }) => {
    const handle = await openSavedOutput(file, opts);
    if (!handle) return null;
    try { return await handle.readFile('utf8'); } finally { await handle.close(); }
  };

  it('reads a file in a tool-results folder', async () => {
    expect(await read(write(saved, 'a.txt'))).toBe('text');
  });
  it('looks in the configured Claude folder', async () => {
    const file = write(saved, 'a.txt');
    vi.stubEnv('CLAUDE_CONFIG_DIR', home);
    expect(await read(file, {})).toBe('text');
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, 'other'));
    expect(await read(file, {})).toBeNull();
  });
  it('accepts a projects folder that is itself a link', async () => {
    write(saved, 'a.txt');
    const link = path.join(home, 'linked');
    fs.symlinkSync(root, link, 'junction');
    expect(await read(path.join(link, '-p', 'session', 'tool-results', 'a.txt'), { root: link })).toBe('text');
  });
  it('refuses files anywhere else', async () => {
    expect(await read(write(home, 'other', 'tool-results', 'a.txt'))).toBeNull();
    expect(await read(write(home, 'projects-2', 'tool-results', 'a.txt'))).toBeNull();
    expect(await read(write(root, '-p', 'session.jsonl'))).toBeNull();
    write(root, '-p', 'memory', 'a.txt');
    expect(await read([saved, '..', '..', 'memory', 'a.txt'].join(path.sep))).toBeNull();
  });
  it('refuses a tool-results folder that links out', async () => {
    write(home, 'tool-results', 'a.txt');
    const link = path.join(root, '-p', 'other', 'tool-results');
    fs.mkdirSync(path.dirname(link));
    fs.symlinkSync(path.join(home, 'tool-results'), link, 'junction');
    expect(await read(path.join(link, 'a.txt'))).toBeNull();
  });
});
