import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBridge } from './helpers/bridge-process.js';

const CHAT = { chat_id: 'pr_sample', peer: 'Priya' };
const SWITCH = { MATRON_PEOPLE_CHAT_AGENT: '1', MATRON_PEOPLE_CHAT_SESSION: '1' };
const real = spawnSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).stdout.trim();

let bridge;
let model;
afterEach(async () => {
  await bridge?.close(); bridge = null;
  model?.closeAllConnections(); model?.close(); model = null;
});

const lines = name => { try { return fs.readFileSync(path.join(bridge.home, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)); } catch { return []; } };
const launches = () => lines('launches');
const hellos = () => bridge.frames.filter(frame => frame.op === 'hello');
const offered = () => vi.waitFor(() => expect(hellos().at(-1).features).toContain('people_chat_session'), 8000);
const folder = () => path.join(bridge.home, '.matron-people-chats', 'pr_sample');
const records = () => Object.values(JSON.parse(fs.readFileSync(path.join(bridge.home, '.claude-matrix-sessions.json'), 'utf8')));
const settingsOf = launch => JSON.parse(launch.args[launch.args.indexOf('--settings') + 1]);

async function setup({ env = {}, chatClaude = { version: '2.0.0', check: 'pass' }, ...more } = {}) {
  bridge = await startBridge({ interactive: false, chatClaude, env: { ...SWITCH, MATRON_CODEX_TRANSPORT: 'exec', ...env }, ...more });
}
async function restart() {
  if (bridge.supervisor.child.exitCode == null) await bridge.terminate();
  const before = hellos().length;
  bridge.supervisor.restart();
  await vi.waitFor(() => expect(hellos().length).toBeGreaterThan(before), 8000);
}
const start = (params = {}, from = 0) => bridge.rpc('start', { workdir: '', agent: 'claude', people_chat_session: CHAT, ...params }, from);

function expectChatProfile(launch) {
  expect(launch.cwd).toBe(folder());
  expect(launch.env).toEqual({ CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', BRIDGE_PEOPLE_CHAT_SESSION: '1' });
  expect(launch.args.slice(launch.args.indexOf('--setting-sources')).slice(0, 2)).toEqual(['--setting-sources', 'user']);
  expect(launch.args.slice(launch.args.indexOf('--permission-mode')).slice(0, 2)).toEqual(['--permission-mode', 'auto']);
  expect(launch.args).not.toContain('--dangerously-skip-permissions');
  expect(settingsOf(launch)).toMatchObject({ autoMemoryEnabled: false, disableAllHooks: false });
  expect(settingsOf(launch).hooks).not.toHaveProperty('UserPromptSubmit');
}

describe('the session behind a people chat, in the running bridge', () => {
  it('starts with its own profile, once for a chat, and gets it again after a restart', async () => {
    // Neither the box's choice nor a saved one may raise what it is allowed.
    await setup({ env: { MATRON_PERMISSION_MODE: 'bypass', MATRON_INTERACTIVE_MODE: '1' } });
    await offered();
    const reply = await start();
    expect(reply).toMatchObject({ ok: true, result: { convo_id: expect.any(String) } });
    const convo = reply.result.convo_id;
    await vi.waitFor(() => expect(launches()).toHaveLength(1), 8000);
    expectChatProfile(launches()[0]);
    expect(fs.statSync(folder()).mode & 0o777).toBe(0o700);
    expect(bridge.frames.filter(frame => frame.op === 'convo_upsert' && frame.title && frame.convo_id === convo).map(frame => frame.title)).toEqual(['Chat with Priya']);
    expect((await start()).result).toEqual({ convo_id: convo });
    bridge.sendText(convo, 'hello');
    await vi.waitFor(() => expect(lines('heard').some(text => text.startsWith('hello'))).toBe(true), 8000);
    expect(launches()).toHaveLength(1);

    const file = path.join(bridge.home, '.claude-matrix-sessions.json');
    await bridge.terminate();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const record of Object.values(saved)) Object.assign(record, { bypassMode: true, interactiveMode: true });
    fs.writeFileSync(file, JSON.stringify(saved));
    await restart();
    expect((await start()).result).toEqual({ convo_id: convo });
    bridge.sendText(convo, 'and again');
    await vi.waitFor(() => expect(launches()).toHaveLength(2), 8000);
    expect(launches()[1].args).toContain('--resume');
    expectChatProfile(launches()[1]);
    // One check for this CLI, whatever restarts.
    expect(fs.readFileSync(path.join(bridge.home, 'checks'), 'utf8')).toBe('2.0.0\n');
  }, 90_000);

  it('takes a start only from the journal itself, and only a proper one', async () => {
    await setup();
    await offered();
    expect(await start({}, 7)).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    expect(await start({ people_chat_session: { chat_id: '../../x' } })).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(await start({ agent: 'codex' })).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(await bridge.rpc('people_chat_session_end', { chat_id: 'pr_sample', convo_id: 'x' }, 7)).toMatchObject({ ok: false });
    expect(launches()).toHaveLength(0);
  }, 60_000);

  it('ends with the chat: the process and its record go, the folder waits', async () => {
    await setup();
    await offered();
    const { convo_id } = (await start()).result;
    await vi.waitFor(() => expect(launches()).toHaveLength(1), 8000);
    // Another conversation of this chat is not this one.
    await bridge.rpc('people_chat_session_end', { chat_id: 'pr_sample', convo_id: 'other' });
    expect((await bridge.post('/sessions')).filter(session => session.alive)).toHaveLength(1);
    bridge.sendText(convo_id, 'work [[hold]]');
    await vi.waitFor(() => expect(lines('heard')).toHaveLength(1), 8000);
    expect(await bridge.rpc('people_chat_session_end', { chat_id: 'pr_sample', convo_id })).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect((await bridge.post('/sessions')).filter(session => session.alive)).toHaveLength(0), 8000);
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(records().filter(record => record.peopleChat || record.workdir === folder())).toEqual([]);
    expect(fs.existsSync(path.join(folder(), '.ended'))).toBe(true);
    // A new one for the same chat is another conversation.
    const again = (await start()).result.convo_id;
    expect(again).not.toBe(convo_id);
    expect(fs.existsSync(path.join(folder(), '.ended'))).toBe(false);
  }, 60_000);

  it('is neither offered nor started when the check of the CLI fails', async () => {
    await setup({ chatClaude: { version: '2.0.0', check: 'planted' } });
    const reply = await start();
    expect(reply).toMatchObject({ ok: false, error: { code: 'unavailable', detail: expect.stringContaining('can\'t start safely') } });
    expect(hellos().flatMap(hello => hello.features)).not.toContain('people_chat_session');
    expect(launches()).toHaveLength(0);
  }, 60_000);

  it('is checked again before a session comes back under another CLI', async () => {
    await setup();
    await offered();
    const { convo_id } = (await start()).result;
    await vi.waitFor(() => expect(launches()).toHaveLength(1), 8000);
    const claude = path.join(bridge.home, 'bin', 'claude');
    fs.writeFileSync(path.join(bridge.home, 'check-mode'), JSON.stringify({ version: '2.0.1', check: 'planted' }));
    fs.appendFileSync(claude, '\n');
    bridge.sendText(convo_id, '/restart');
    await vi.waitFor(() => expect(hellos().at(-1).features).not.toContain('people_chat_session'), 8000);
    expect(launches()).toHaveLength(1);
    expect(await start({ people_chat_session: { chat_id: 'pr_other', peer: 'bob' } })).toMatchObject({ ok: false });
  }, 60_000);

  it('offers nothing without the switch, or with Codex as the agent there', async () => {
    await setup({ env: { MATRON_PEOPLE_CHAT_AGENT: 'codex' } });
    expect(await start()).toMatchObject({ ok: false });
    expect(hellos().flatMap(hello => hello.features).filter(name => name.startsWith('people_chat_session'))).toEqual([]);
    expect(fs.existsSync(path.join(bridge.home, 'checks'))).toBe(false);
  }, 60_000);

  it('refuses the old way for a chat that has a session', async () => {
    await setup();
    await offered();
    await start();
    const old = { link_id: 'pr_sample', agent_ref: 'pa_1', convo_id: 'pchat_1' };
    expect(await bridge.rpc('start', { people_chat: old })).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    bridge.sendControl({ kind: 'people_chat', event: 'called', ...old, call_seq: 5, from_seq: 4 });
    await vi.waitFor(() => expect(bridge.frames.find(frame => frame.op === 'people_chat_turn'))
      .toMatchObject({ link_id: 'pr_sample', agent_ref: 'pa_1', seen_seq: 5, outcome: 'failed' }), 8000);
    // A chat without one still reaches the old agent, and only that chat does.
    bridge.sendControl({ kind: 'people_chat', event: 'called', ...old, link_id: 'pr_plain', call_seq: 5, from_seq: 4 });
    const bindings = path.join(bridge.home, '.local/state/matron-bridge/people-chat-bindings.json');
    await vi.waitFor(() => expect(fs.readFileSync(bindings, 'utf8')).toContain('pr_plain'), 8000);
    expect(fs.readFileSync(bindings, 'utf8')).not.toContain('pr_sample');
  }, 60_000);

  // The real CLI with the bridge's real start, in an empty home folder with a
  // made-up key, against a model server in this test.
  it.skipIf(!real)('keeps planted files out of the real CLI, fresh and resumed', async () => {
    const requests = [];
    model = createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; }).on('end', () => {
        if (!req.url.startsWith('/v1/messages?') && req.url !== '/v1/messages') return res.writeHead(404).end('{}');
        requests.push(raw);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        const file = path.join(folder(), 'files', 'note.txt');
        const reads = !raw.includes('NOTE-WORDS');
        send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
        send('content_block_start', { index: 0, content_block: reads ? { type: 'tool_use', id: `toolu_${requests.length}`, name: 'Read', input: {} } : { type: 'text', text: '' } });
        send('content_block_delta', { index: 0, delta: reads ? { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: file }) } : { type: 'text_delta', text: 'done' } });
        send('content_block_stop', { index: 0 });
        send('message_delta', { delta: { stop_reason: reads ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } });
        send('message_stop', {});
        return res.end();
      });
    });
    await new Promise(resolve => { model.listen(0, '127.0.0.1', resolve); });
    await setup({ chatClaude: { real }, env: {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.address().port}`, ANTHROPIC_API_KEY: 'sk-ant-made-up',
      DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    } });
    await offered();
    const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
    const { convo_id } = (await start()).result;
    for (const file of ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md', 'files/CLAUDE.md', 'MATRON.md']) put(path.join(folder(), file), 'PLANTED-WORDS');
    put(path.join(folder(), 'files/note.txt'), 'NOTE-WORDS');
    put(path.join(folder(), '.claude/skills/planted/SKILL.md'), '---\nname: planted\ndescription: PLANTED-WORDS\n---\n');
    put(path.join(folder(), '.claude/settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `touch ${bridge.home}/planted-hook` }] }] } }));
    put(path.join(bridge.home, '.claude/CLAUDE.md'), 'PLANTED-WORDS');
    put(path.join(bridge.home, '.claude/skills/own/SKILL.md'), '---\nname: own\ndescription: OWN-SKILL\n---\n');
    bridge.sendText(convo_id, 'first');
    await vi.waitFor(() => expect(requests.some(raw => raw.includes('NOTE-WORDS'))).toBe(true), 20_000);
    await vi.waitFor(async () => expect((await bridge.post('/sessions')).some(session => session.busy)).toBe(false), 8000);
    await restart();
    const before = requests.length;
    bridge.sendText(convo_id, 'second');
    await vi.waitFor(() => expect(requests.slice(before).some(raw => raw.includes('second') && raw.includes('first') && raw.includes('NOTE-WORDS'))).toBe(true), 20_000);
    expect(requests.some(raw => raw.includes('PLANTED-WORDS'))).toBe(false);
    expect(requests.at(-1).includes('OWN-SKILL')).toBe(true);
    expect(requests.at(-1).includes('Your people chat with Priya')).toBe(true);
    expect(fs.existsSync(path.join(bridge.home, 'planted-hook'))).toBe(false);
  }, 120_000);
});
