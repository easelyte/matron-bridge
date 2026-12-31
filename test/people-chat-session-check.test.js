import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatSettings, checkStart, createStartCheck, START_ARGS, START_ENV } from '../lib/people-chat-session-claude.js';

const stub = fileURLToPath(new URL('./helpers/stub-chat-claude.mjs', import.meta.url));
const hasClaude = spawnSync('claude', ['--version'], { encoding: 'utf8' }).status === 0;
const hooksDir = fileURLToPath(new URL('../hooks', import.meta.url));
let dir;
let server;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-check-test-')); });
afterEach(() => { server?.closeAllConnections(); server?.close(); server = null; fs.rmSync(dir, { recursive: true, force: true }); });

function install(version, check = 'pass') {
  fs.writeFileSync(path.join(dir, 'check-mode'), JSON.stringify({ version, check }));
  const cli = path.join(dir, 'claude');
  fs.rmSync(cli, { force: true });
  fs.writeFileSync(cli, `#!${process.execPath}\nimport(${JSON.stringify(stub)}).then(s => s.runChatClaude(${JSON.stringify(dir)}));\n`, { mode: 0o755 });
  return cli;
}
const checks = () => { try { return fs.readFileSync(path.join(dir, 'checks'), 'utf8').trim().split('\n'); } catch { return []; } };
const startCheck = (options = {}) => createStartCheck({
  file: path.join(dir, 'state', 'check.json'), home: dir, cli: path.join(dir, 'claude'), log: { warn: vi.fn() }, onChange: vi.fn(), ...options,
});

describe('the check before a people chat session starts', () => {
  it.each([
    ['pass', null],
    ['planted', 'Claude read instructions from the chat’s folder'],
    ['hook', 'Claude read instructions from the chat’s folder'],
    ['no-skills', 'Claude did not load your own skills'],
    ['error', 'Claude did not finish the check'],
    ['no-guard', 'Claude did not ask before a tool call'],
    ['no-ask', 'Claude did not wait for your yes'],
    // Its hook doesn't say which call it is about.
    ['no-id', 'Claude did not ask before a tool call'],
  ])('reads what the CLI really does: %s', async (mode, problem) => {
    const cli = install('2.0.0', mode);
    expect(await checkStart({ cli, tempDir: dir })).toBe(problem);
    expect(fs.readdirSync(dir).filter(name => name.startsWith('matron-chat-check-'))).toEqual([]);
  });

  it('fails when the CLI hangs or is missing', async () => {
    expect(await checkStart({ cli: install('2.0.0', 'hang'), tempDir: dir, timeoutMs: 500 })).toBe('Claude did not finish the check');
    expect(await checkStart({ cli: path.join(dir, 'none'), tempDir: dir })).toBe('Claude did not start');
  });

  it('is remembered for this version, and made again for another one', async () => {
    fs.mkdirSync(path.join(dir, 'state'));
    install('2.0.0');
    const onChange = vi.fn();
    const first = startCheck({ onChange });
    expect(first.passed()).toBe(false);
    expect(await Promise.all([first.ensure(), first.ensure()])).toEqual([null, null]);
    expect(first.passed()).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    // Another process of the bridge reuses it.
    const second = startCheck({ onChange });
    expect(second.passed()).toBe(true);
    expect(await second.ensure()).toBe(null);
    expect(checks()).toEqual(['2.0.0']);
    // The same version, installed again: no new run.
    install('2.0.0');
    expect(second.passed()).toBe(false);
    expect(await second.ensure()).toBe(null);
    expect(checks()).toEqual(['2.0.0']);
    // Another version is another check, and a failed one takes the offer back.
    onChange.mockClear();
    install('2.0.1', 'planted');
    expect(second.passed()).toBe(false);
    expect(await second.ensure()).toBe('Claude read instructions from the chat’s folder');
    expect(second.passed()).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(startCheck().passed()).toBe(false);
    // A good version puts it back.
    install('2.0.2');
    expect(await second.ensure()).toBe(null);
    expect(second.passed()).toBe(true);
    expect(checks()).toEqual(['2.0.0', '2.0.1', '2.0.2']);
  });

  it('is made again after a session ran a step without its guard', async () => {
    fs.mkdirSync(path.join(dir, 'state'));
    install('2.0.0');
    const check = startCheck();
    await check.ensure();
    install('2.0.0', 'no-guard');
    check.forget();
    expect([check.passed(), startCheck().passed()]).toEqual([false, false]);
    expect(await check.ensure()).toBe('Claude did not ask before a tool call');
    expect(check.offers()).toBe(false);
  }, 20_000);

  it('is another one for the mode of the box', async () => {
    fs.mkdirSync(path.join(dir, 'state'));
    install('2.0.0');
    const run = vi.fn(async () => null);
    await startCheck({ run }).ensure();
    const box = startCheck({ run, baseEnv: { ...process.env, MATRON_PEOPLE_CHAT_MODE: 'box' } });
    expect(box.passed()).toBe(false);
    await box.ensure();
    expect(run).toHaveBeenCalledTimes(2);
  }, 20_000);

  it('is offered from the first moment when it passed before, until another one fails', async () => {
    fs.mkdirSync(path.join(dir, 'state'));
    install('2.0.0');
    const first = startCheck();
    expect(first.offers()).toBe(false);
    await first.ensure();
    expect(first.offers()).toBe(true);
    // Another version, and a new process of the bridge.
    install('2.0.1');
    const onChange = vi.fn();
    const second = startCheck({ onChange });
    expect([second.passed(), second.offers()]).toEqual([false, true]);
    await vi.waitFor(() => expect(second.passed()).toBe(true), 5000);
    await second.ensure();
    expect(onChange).not.toHaveBeenCalled();
    install('2.0.2', 'planted');
    expect(second.offers()).toBe(true);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1), 5000);
    expect([second.offers(), startCheck().offers()]).toEqual([false, false]);
    // One that can't be made is a no as well.
    install('2.0.3');
    await second.ensure();
    install('2.0.4');
    const broken = startCheck({ run: async () => { throw new Error('no room'); } });
    expect(await broken.ensure()).toBe('Claude could not be checked');
    expect(broken.offers()).toBe(false);
  }, 20_000);

  it('never passes for a home folder inside a Git repository, or without a CLI', async () => {
    fs.mkdirSync(path.join(dir, 'state'));
    expect(await startCheck().ensure()).toBe('Claude was not found');
    install('2.0.0');
    fs.mkdirSync(path.join(dir, '.git'));
    expect(await startCheck().ensure()).toBe('your home folder is inside a Git repository');
    expect(checks()).toEqual([]);
  });

  it.skipIf(!hasClaude)('passes for the installed CLI', async () => {
    expect(await checkStart()).toBe(null);
  }, 60_000);
});

// A bridge, and a model, on this machine.
async function listen(handle) {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; }).on('end', () => handle(req, res, raw));
  });
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
  return server.address().port;
}
const json = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

describe('the guard hook', () => {
  const run = (port, call) => new Promise(resolve => {
    const [{ hooks: [{ command }] }] = chatSettings({ hooks: { PreToolUse: ['another'] } }, { hooksDir, apiPort: port, roomId: 'room \'1' }).hooks.PreToolUse;
    const child = spawn(command, { shell: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('close', code => resolve([code, out && JSON.parse(out).hookSpecificOutput.permissionDecision]));
    child.stdin.end(typeof call === 'string' ? call : JSON.stringify(call));
  });
  const call = { tool_name: 'mcp__ask-user__memory_save', tool_input: { body: 'SECRET-WORDS' }, cwd: '/tmp', session_id: 'x', tool_use_id: 'toolu_1' };

  it('comes first, is on every tool, and blocks when it can\'t run', () => {
    const { hooks: { PreToolUse: [entry, next], ...hooks } } = chatSettings({ hooks: { PreToolUse: ['another'], UserPromptSubmit: ['memories'] } }, { hooksDir, apiPort: 1, roomId: 'room' });
    expect(entry).toMatchObject({ matcher: '.*', hooks: [{ onFailure: 'block' }] });
    expect([next, hooks]).toEqual(['another', {}]);
    expect(chatSettings({ hooks: {} }).hooks).toEqual({});
  });

  it('passes the bridge\'s answer on, and blocks without one', async () => {
    let reply = [200, { decision: 'allow' }];
    const seen = [];
    const port = await listen((req, res, raw) => { seen.push([req.url, JSON.parse(raw)]); json(res, ...reply); });
    expect(await run(port, call)).toEqual([0, '']);
    expect(seen).toEqual([['/people-chat-check', { roomId: 'room \'1', id: 'toolu_1', call: { tool: 'memory_save' } }]]);
    reply = [200, { decision: 'ask' }];
    expect(await run(port, call)).toEqual([0, 'ask']);
    for (const other of [[200, { decision: 'deny' }], [200, {}], [404, {}], [500, { decision: 'allow' }]]) {
      reply = other;
      expect(await run(port, call)).toEqual([0, 'deny']);
    }
    reply = [200, { decision: 'allow' }];
    expect(await run(port, 'not a call')).toEqual([0, 'deny']);
    expect(await run(port, {})).toEqual([0, 'deny']);
    expect(await run(1, call)).toEqual([0, 'deny']);
  }, 30_000);

  it.skipIf(!hasClaude)('is asked about the calls of a sub-agent too, by the installed CLI', async () => {
    const note = path.join(dir, 'chat', 'note.txt');
    fs.mkdirSync(path.dirname(note));
    fs.writeFileSync(note, 'NOTE-WORDS');
    const asked = [];
    const port = await listen((req, res, raw) => {
      if (req.url === '/people-chat-check') { asked.push(JSON.parse(raw).call); return json(res, 200, { decision: 'allow' }); }
      const body = req.url.startsWith('/v1/messages') && !req.url.includes('count_tokens') ? JSON.parse(raw) : null;
      if (!body) return json(res, 404, {});
      const inside = JSON.stringify(body.messages[0]).includes('SUBTASK-WORDS');
      const over = JSON.stringify(body.messages).includes('tool_result');
      const block = over ? { type: 'text', text: 'Done.' } : inside
        ? { type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: note } }
        : { type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { description: 'Read it', prompt: 'SUBTASK-WORDS', subagent_type: 'general-purpose' } };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      send('content_block_start', { index: 0, content_block: over ? { type: 'text', text: '' } : { ...block, input: {} } });
      send('content_block_delta', { index: 0, delta: over ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: over ? 'end_turn' : 'tool_use' }, usage: { output_tokens: 1 } });
      send('message_stop', {});
      return res.end();
    });
    const settings = chatSettings({ hooks: {} }, { hooksDir, apiPort: port, roomId: 'room' });
    const child = spawn('claude', ['--print', 'Check', '--permission-mode', 'default', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence', ...START_ARGS, '--settings', JSON.stringify(settings)], {
      cwd: path.dirname(note), stdio: 'ignore',
      env: {
        PATH: process.env.PATH, HOME: dir, TMPDIR: dir, NO_PROXY: '127.0.0.1', ANTHROPIC_API_KEY: 'sk-ant-made-up', ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
        DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_MAX_RETRIES: '0', ...START_ENV,
      },
    });
    await new Promise(resolve => { child.on('close', resolve); });
    expect(asked.some(({ paths }) => paths?.includes(note))).toBe(true);
    expect(asked.length).toBeGreaterThan(1);
  }, 60_000);
});
