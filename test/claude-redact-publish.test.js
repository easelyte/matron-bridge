import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { createPublishRedactor } from '../lib/redact.js';
import { createClaudePublishGuard, PENDING_REDACTION_TEXT } from '../lib/claude-publish.js';
import { createToolStreamPump, decodeByteExact, toolOutputSnippet } from '../lib/tool-stream-pump.js';
import { computeEditDiff } from '../lib/edit-diff.js';
import { openOwnLiveLog } from '../lib/live-log-dir.js';
import { openSavedOutput } from '../lib/bash-result-record.js';
import { armReplyRef, settleReplyRef, streamRefFor } from '../lib/journal-stream.js';
import { sessionMessageModel, withMessageModel } from '../lib/message-model.js';
import { ordinaryEscapedJsonCases, publicationRedactionCases, chatStrictLabelCases, STRUCTURED_SECRET } from './fixtures/redaction-text.js';

const fixture = 'SENTINEL_PRIVATE';
const policy = "patterns:\n  - name: fixture\n    regex: 'SENTINEL_[A-Z]+'";
const guard = () => createClaudePublishGuard({ redact: createPublishRedactor({
  configPath: '/fixture/policy.yaml', env: {}, readFileSyncFn: () => policy, log: { warn() {}, error() {} },
}) });
const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function sourceOf(name) {
  const start = source.indexOf(`function ${name}(`);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}
const dirs = [];
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));
function logFile(content) {
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-publish-'));
  dirs.push(dir);
  const file = path.join(dir, 'tool.log');
  writeFileSync(file, content, { mode: 0o600 });
  return file;
}
// A file where Claude saves long output: <projects>/<dir>/<session>/tool-results.
const projects = mkdtempSync(path.join(tmpdir(), 'claude-projects-'));
afterAll(() => rmSync(projects, { recursive: true, force: true }));
function savedFile(content) {
  const dir = path.join(projects, '-p', 'session', 'tool-results');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'out.txt');
  writeFileSync(file, content, { mode: 0o600 });
  return file;
}

it('redacts a subagent command and its structured step before display truncation', () => {
  const input = { command: `echo ${'x'.repeat(80)} ${fixture}` };
  const result = guard().tool('Bash', input);
  expect(JSON.stringify(result)).not.toContain('SENTINEL_');
  expect(result.body).toContain('[REDACTED');
  expect(result.step.command).not.toContain('SENTINEL_');
  expect(input.command).toContain(fixture); // source event is unchanged
});

it('fails closed when the configured policy cannot load', () => {
  const redact = createPublishRedactor({ configPath: '/fixture/missing', env: {}, readFileSyncFn: () => { throw Error(fixture); }, log: { error() {} } });
  const safe = createClaudePublishGuard({ redact });
  expect(safe.text(fixture)).toContain('withheld');
  expect(safe.log(Buffer.from(fixture))).not.toContain(fixture);
  expect(JSON.stringify(safe.tool('Bash', { command: fixture }))).not.toContain(fixture);
});

it('redacts complete multiline values before an assistant message is split', () => {
  const received = [];
  const session = { responseBuffer: 'token="first-line\n' + 'fixture-data\n'.repeat(1000) + 'last-line"', sendCallback: body => received.push(body) };
  const context = vm.createContext({ claudePublish: guard(), briefContextReport: () => null,
    recordConversationMessage() {}, applyFallbackTitle() {}, SERVER_LABEL: 'fixture', updateRoomName() {},
    armReplyRef, settleReplyRef, sessionMessageModel, withMessageModel, replyTurnCauses: () => null, relayedForReply: () => null, splitMessage: text => text.match(/.{1,80}/gs),
  });
  vm.runInContext(sourceOf('flushResponse'), context);
  context.flushResponse(session);
  expect(received.length).toBeGreaterThan(0);
  expect(received.join('')).toContain('[REDACTED');
  expect(received.join('')).not.toMatch(/first-line|fixture-data|last-line/);
});

it.each([...publicationRedactionCases, ...chatStrictLabelCases])('redacts structured assistant output before publication: $label', ({ text, secrets = [STRUCTURED_SECRET], preserve = [] }) => {
  const received = [];
  const session = { responseBuffer: text, sendCallback: body => received.push(body) };
  const context = vm.createContext({ claudePublish: createClaudePublishGuard({ redact: createPublishRedactor({ env: {} }) }),
    briefContextReport: () => null, recordConversationMessage() {}, applyFallbackTitle() {}, SERVER_LABEL: 'fixture', updateRoomName() {},
    armReplyRef, settleReplyRef, sessionMessageModel, withMessageModel, replyTurnCauses: () => null, relayedForReply: () => null, splitMessage: value => [value],
  });
  vm.runInContext(sourceOf('flushResponse'), context);
  context.flushResponse(session);
  expect(received).toHaveLength(1);
  for (const value of secrets) expect(received[0]).not.toContain(value);
  for (const value of preserve) expect(received[0]).toContain(value);
  expect(received[0]).toContain('[REDACTED:');
  if (text.startsWith('{')) expect(JSON.parse(received[0]).next).toBe('outer ordinary');
});

it.each(ordinaryEscapedJsonCases)('publishes $label and keeps edit-diff sources intact', ({ text }) => {
  const received = [];
  const safe = createClaudePublishGuard({ redact: createPublishRedactor({ env: {} }) });
  const session = { responseBuffer: text, sendCallback: body => received.push(body) };
  const context = vm.createContext({ claudePublish: safe, briefContextReport: () => null,
    recordConversationMessage() {}, applyFallbackTitle() {}, SERVER_LABEL: 'fixture', updateRoomName() {},
    armReplyRef, settleReplyRef, sessionMessageModel, withMessageModel, replyTurnCauses: () => null, relayedForReply: () => null, splitMessage: value => [value],
  });
  vm.runInContext(sourceOf('flushResponse'), context);
  context.flushResponse(session);
  expect(received).toEqual([text]);
  expect(safe.log(Buffer.from(text))).toBe(text);
  expect(safe.diffSource(text)).toBe(text);
  const file = logFile(text);
  const diff = computeEditDiff('Write', { file_path: file, content: text + '\nadded line\n' }, path.dirname(file), { redact: safe.diffSource });
  expect(diff.diff).toContain('+added line');
});

it('never publishes a partial assistant prefix', () => {
  const stream = vi.fn();
  const context = vm.createContext({ JOURNAL_ENABLED: true, journalConvoIdFor: () => 'convo', streamRefFor,
    PENDING_REDACTION_TEXT, AGENT_CODEX: 'codex', journalPublisher: { stream, endStream() {} },
  });
  vm.runInContext(sourceOf('journalStream'), context);
  const session = {};
  for (let i = 1; i <= fixture.length; i++) context.journalStream(session, 'message', fixture.slice(0, i));
  expect(stream).toHaveBeenCalled();
  expect(stream.mock.calls.every(call => call[2] === PENDING_REDACTION_TEXT)).toBe(true);
  context.journalStream({ agent: 'codex' }, 'message', 'already sanitized by Codex');
  expect(stream.mock.calls.at(-1)[2]).toBe('already sanitized by Codex');
});

it('does not send raw command chunks through live, resync or final flush', async () => {
  const logPath = logFile('SENTINEL_');
  const streamAppend = vi.fn();
  const pump = createToolStreamPump({ logPath, convoId: 'convo', messageRef: 'tool', streamAppend, deferPublication: true, chunkBytes: 4 });
  pump.start();
  appendFileSync(logPath, 'PRIVATE\n');
  pump.resync(0);
  pump.stop();
  await pump.flushFinal();
  expect(streamAppend).not.toHaveBeenCalled();
});

describe('real log completion handler', () => {
  async function finalize(content, { cap = 20000, truncated = false, exitCode = 0, openSaved = p => openSavedOutput(p, { root: projects }), ...record } = {}) {
    const logPath = content === null ? '/nonexistent/matron-cmd.log' : logFile(content);
    let resolve;
    const done = new Promise(r => { resolve = r; });
    const uploadMedia = vi.fn(async () => ({ media_id: 'blob' }));
    const finalizeToolOutput = vi.fn((...args) => resolve(args));
    const entry = { logPath, messageRef: 'tool', convoId: 'convo', command: `echo ${fixture}`, pump: { stop() {}, flushFinal: async () => {} } };
    const registry = new Map([['entry', entry]]);
    const context = vm.createContext({ toolStreamPumps: registry, openOwnLiveLog, openSavedOutput: openSaved, Buffer, claudePublish: guard(),
      TOOL_LOG_UPLOAD_MAX_BYTES: cap, TOOL_SNIPPET_READ_BYTES: 64 * 1024, decodeByteExact, toolOutputSnippet,
      journalPublisher: { uploadMedia, finalizeToolOutput }, console,
    });
    vm.runInContext(sourceOf('finalizeToolStreamEntry'), context);
    context.finalizeToolStreamEntry('entry', entry, { truncated, exitCode, ...record });
    const result = await done;
    expect(registry.size).toBe(0);
    return { upload: uploadMedia.mock.calls[0]?.[0].bytes.toString('utf8'), payload: result[2] };
  }
  it('uses redacted bytes for the downloaded log and the completion snippet', async () => {
    const result = await finalize(`start\nTOKEN=${fixture}\nfinished\n`);
    expect(result.upload).toContain('[REDACTED');
    expect(result.payload.snippet).toContain('[REDACTED');
    expect(JSON.stringify(result)).not.toContain(fixture);
    expect(result.payload.blob_ref).toBe('blob');
  });
  it.each([{ cap: 10 }, { truncated: true }, { exitCode: null }])('withholds a log without complete context: %j', async options => {
    const result = await finalize('token="\n' + fixture.repeat(10) + '\n"', options);
    expect(result.upload).toContain('withheld');
    expect(result.payload.snippet).toContain('withheld');
    expect(JSON.stringify(result)).not.toContain(fixture);
  });
  it('publishes the redacted tool result when the command left no log', async () => {
    const result = await finalize(null, { resultText: `start\nTOKEN=${fixture}\nfinished`, resultComplete: true });
    expect(result.payload.snippet).toContain('finished');
    expect(result.upload).toContain('[REDACTED');
    expect(JSON.stringify(result)).not.toContain(fixture);
  });
  it('prefers the log over the tool result', async () => {
    const result = await finalize('from the log\n', { resultText: 'from the result', resultComplete: true });
    expect(result.payload.snippet).toContain('from the log');
    expect(JSON.stringify(result)).not.toContain('from the result');
  });
  it('reads the full output Claude saved for a long result', async () => {
    const savedOutputPath = savedFile(`start\nTOKEN=${fixture}\nlast line\n`);
    const result = await finalize(null, { resultText: 'preview only', savedOutputPath });
    expect(result.payload.snippet).toContain('last line');
    expect(JSON.stringify(result)).not.toContain('preview only');
    expect(JSON.stringify(result)).not.toContain(fixture);
  });
  it('does not read a file outside the folder Claude saves results in', async () => {
    const savedOutputPath = logFile('not command output\n');
    const result = await finalize(null, { resultText: 'preview only', savedOutputPath });
    expect(result.payload.snippet).toContain('withheld');
    expect(JSON.stringify(result)).not.toContain('not command output');
  });
  it('withholds a result Claude cut the middle out of', async () => {
    const result = await finalize(null, { exitCode: 1, resultText: 'start\n\n... [9 characters truncated] ...\n\nfinished', resultComplete: false });
    expect(result.payload.snippet).toContain('withheld');
    expect(JSON.stringify(result)).not.toContain('finished');
  });
  it('publishes no file for a command without output', async () => {
    const result = await finalize(null, { resultText: '', resultComplete: true });
    expect(result.payload).toMatchObject({ snippet: '', blob_ref: null });
  });
  it('withholds a preview when the saved full output cannot be read', async () => {
    const result = await finalize(null, { resultText: `TOKEN=${fixture}`, savedOutputPath: path.join(projects, 'none', 'tool-results', 'out.txt') });
    expect(result.payload.snippet).toContain('withheld');
    expect(JSON.stringify(result)).not.toContain(fixture);
  });
  it.each(['stat', 'read'])('withholds a preview when the saved full output opens but %s fails', async failing => {
    const close = vi.fn(async () => {});
    const handle = { stat: async () => ({ size: 10 }), read: async () => ({ bytesRead: 10 }), close };
    handle[failing] = async () => { throw Error('EIO'); };
    const result = await finalize(null, { resultText: `TOKEN=${fixture}`, savedOutputPath: '/saved/out.txt', openSaved: async () => handle });
    expect(result.payload.snippet).toContain('withheld');
    expect(JSON.stringify(result)).not.toContain(fixture);
    expect(close).toHaveBeenCalledTimes(1);
  });
});


it('redacts both sources of parent and child diff cards before rendering or truncation', () => {
  const secret = 'password: |\n  fixture-old-value\n  another-line\n';
  const file = logFile(secret);
  const context = vm.createContext({ path, computeEditDiff, claudePublish: guard(), generateFileLink: () => null });
  vm.runInContext(sourceOf('buildEditDiffPayload'), context);
  const session = { workdir: path.dirname(file) };
  const updated = 'header\npassword: |\n  fixture-new-value\n  more-lines\n';
  for (const [tool, input] of [
    ['Edit', { file_path: file, old_string: secret, new_string: updated }],
    ['MultiEdit', { file_path: file, edits: [{ old_string: secret, new_string: updated }] }],
    ['Write', { file_path: file, content: updated }],
    ['Write', { file_path: file, content: 'token="' + 'fixture-data\n'.repeat(500) + '"\nnew value' }],
  ]) {
    const payload = context.buildEditDiffPayload(session, tool, input, null);
    expect(payload).not.toBeNull();
    expect(payload.diff).not.toMatch(/fixture-old-value|another-line|fixture-new-value|more-lines|fixture-data/);
    expect(payload.diff).toContain('[REDACTED');
  }
});

it('redacts a task description before its display cap', () => {
  const start = source.indexOf("const desc = claudePublish.text(input.description");
  const snippet = source.slice(start, source.indexOf("isKeyEvent = true;", start));
  const context = vm.createContext({ claudePublish: guard(), input: { description: 'token="' + 'fixture-data'.repeat(40) + '"' } });
  vm.runInContext(`let indicator; ${snippet}; this.result = indicator;`, context);
  expect(context.result).not.toContain('fixture-data');
  expect(context.result).toContain('[REDACTED');
});


it('withholds oversized operator-pattern records before any truncation', () => {
  const pattern = "patterns:\n  - name: multiline\n    regex: 'BEGIN[\\s\\S]*END'";
  const safe = createClaudePublishGuard({ redact: createPublishRedactor({ configPath: '/fixture/policy.yaml', env: {},
    readFileSyncFn: () => pattern, log: { warn() {} }, throwOnOversize: true,
  }) });
  const secret = 'BEGIN\n' + 'fixture-data\n'.repeat(30000) + 'END';
  expect(safe.text(secret)).not.toContain('fixture-data');
  expect(safe.log(Buffer.from(secret))).not.toContain('fixture-data');
  const file = logFile(secret);
  for (const [tool, input] of [
    ['Write', { file_path: file, content: 'safe replacement' }],
    ['Write', { file_path: file, content: secret }],
    ['Edit', { old_string: secret, new_string: 'safe replacement' }],
  ]) expect(computeEditDiff(tool, input, path.dirname(file), { redact: safe.diffSource })).toBeNull();
});

it('keeps complete large baseline-only output and diffs', () => {
  const safe = createClaudePublishGuard({ redact: createPublishRedactor({ env: {}, oversizePolicy: 'drop' }) });
  const content = 'ordinary line\n'.repeat(24000);
  expect(safe.text(content)).toBe(content);
  expect(safe.log(Buffer.from(content))).toBe(content);
  const file = logFile(content);
  const diff = computeEditDiff('Write', { file_path: file, content: content + 'added line\n' }, path.dirname(file), { redact: safe.diffSource });
  expect(diff).not.toBeNull();
  expect(diff.added).toBe(1);
  expect(diff.removed).toBe(0);
  expect(diff.diff).toContain('+added line');
});


it('publishes a literal oversize marker without treating it as policy metadata', () => {
  const text = 'Documentation quotes [REDACTED-OVERSIZE: example].';
  expect(guard().text(text)).toBe(text);
  expect(guard().diffSource(text)).toBe(text);
});

it('redacts a large YAML dump without repeatedly splitting its remaining tail', () => {
  const moduleUrl = new URL('../lib/redact.js', import.meta.url).href;
  const script = `import { createPublishRedactor } from ${JSON.stringify(moduleUrl)};
    const source = 'TOKEN: |\\n  fixture-value\\n'.repeat(50000);
    const safe = createPublishRedactor({ env: {} })(source);
    process.stdout.write(JSON.stringify({ redacted: !safe.includes('fixture-value'), blocks: (safe.match(/REDACTED/g) || []).length }));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 10000, encoding: 'utf8' });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ redacted: true, blocks: 50000 });
}, 15000);

it.each([
  'TOKEN: |\n\r  fixture-first\n  fixture-second\nnext: visible\n',
  'TOKEN: |\n  fixture-first\r  fixture-second\nnext: visible\n',
  'TOKEN: |\r  fixture-first\r  fixture-second\rnext: visible\r',
  'TOKEN: |\r\n\r\n  fixture-first\r\n  fixture-second\r\nnext: visible\r\n',
])('redacts YAML blocks across mixed line endings: %j', source => {
  const safe = guard().text(source);
  expect(safe).not.toMatch(/fixture-first|fixture-second/);
  expect(safe).toContain('[REDACTED');
  expect(safe).toContain('next: visible');
});
