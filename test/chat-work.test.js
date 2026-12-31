import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatWorkFeatures, createChatWork } from '../lib/chat-work.js';
import { codexMcpConfig } from '../lib/codex-mcp.js';
import { buildClaudeSpawnEnv } from '../lib/spawn-env.js';
import { foreignRouteAllowed, decideForeignCall } from '../lib/foreign-turn.js';
import { queueCauses, tagCauses, userMessageCause } from '../lib/turn-cause.js';

const payload = (work_id = 'cw_1', more = {}) => ({ v: 1, work_id, chat_id: 'pr_sample', mission_id: 'mi_1', item: null, follow_up: false, ...more });
const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function setup({ answers = [], ...overrides } = {}) {
  const dir = overrides.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'matron-chat-work-'));
  dirs.push(dir);
  const request = vi.fn(async (_method, _path, { body } = {}) => answers.shift() ?? { status: 200, data: { work_id: 'cw_1', state: body?.state, seq: 9 } });
  const work = createChatWork({
    enabled: true, file: path.join(dir, 'chat-work.json'), request, convoIdFor: session => session.convo,
    redact: value => value.replace('private-value', '[redacted]'), log: { warn: vi.fn() }, wait: async () => {}, ...overrides,
  });
  const sent = () => request.mock.calls.map(([method, url, { body, idemKey } = {}]) => ({ method, url, idemKey, ...body }));
  return { dir, work, request, sent, session: { convo: 'c-1' } };
}
const begin = (f, seq = 5) => f.work.begun(f.session, [userMessageCause('c-1', seq)]);
const settled = () => new Promise(resolve => setImmediate(resolve));

describe('chat_work_answer features', () => {
  const all = { enabled: true, askUser: true, claude: true, codex: true, appServer: true };
  it.each([
    [all, ['chat_work_answer', 'chat_work_answer_codex']],
    [{ ...all, claude: false }, ['chat_work_answer_codex']],
    [{ ...all, codex: false }, ['chat_work_answer']],
    [{ ...all, appServer: false }, ['chat_work_answer']],
    [{ ...all, claude: false, appServer: false }, []],
    [{ ...all, askUser: false }, []],
    [{ ...all, enabled: false }, []],
  ])('names only the agents that have the tool (%#)', (box, features) => expect(chatWorkFeatures(box)).toEqual(features));
});

describe('a request from a people chat in a work session', () => {
  it('says started once, when the turn that holds it begins', async () => {
    const f = setup();
    expect(f.work.note('c-1', 5, payload())).toBe(true);
    await settled();
    expect(f.sent()).toEqual([]);
    f.work.begun(f.session, [userMessageCause('c-1', 4)]);
    f.work.begun({ convo: 'c-2' }, [userMessageCause('c-2', 5)]);
    f.work.begun(f.session, null);
    await settled();
    expect(f.sent()).toEqual([]);
    begin(f);
    begin(f);
    await settled();
    expect(f.sent()).toEqual([{ method: 'POST', url: '/chat-work/cw_1/answer', idemKey: expect.any(String), convo_id: 'c-1', state: 'started' }]);
  });

  it('finds the request in a full queue too, whose causes are cut', async () => {
    const f = setup();
    const queued = Array.from({ length: 12 }, (_, index) => tagCauses([{ type: 'text', text: 'x' }], [userMessageCause('c-1', index + 1)]));
    f.work.note('c-1', 11, payload());
    const causes = queueCauses(queued);
    expect(JSON.stringify(causes)).not.toContain('c-1:11');
    f.work.begun(f.session, causes, queued);
    await settled();
    expect(f.sent().map(frame => frame.state)).toEqual(['started']);
  });

  it('says it again for a reply to its question, under the same request', async () => {
    const f = setup();
    f.work.note('c-1', 5, payload());
    begin(f);
    expect((await f.work.answer(f.session, { state: 'question', text: 'Which intro?' })).status).toBe(200);
    f.work.note('c-1', 9, payload('cw_1', { follow_up: true }));
    begin(f, 9);
    await settled();
    expect(f.sent().map(frame => frame.state)).toEqual(['started', 'question', 'started']);
    expect(new Set(f.sent().map(frame => frame.idemKey)).size).toBe(3);
  });

  it.each([null, 'cw_1', {}, { work_id: 'cw_1' }, { v: 2, work_id: 'cw_1' }, { v: 1, work_id: '../x' }, { v: 1, work_id: 7 }])('takes no broken payload (%j)', async bad => {
    const f = setup();
    expect(f.work.note('c-1', 5, bad)).toBe(false);
    begin(f);
    await settled();
    expect(f.sent()).toEqual([]);
  });

  it('is off without the switch', async () => {
    const f = setup({ enabled: false });
    expect(f.work.note('c-1', 5, payload())).toBe(false);
    begin(f);
    expect((await f.work.answer(f.session, { state: 'done', text: 'x', work_id: 'cw_1' })).status).toBe(404);
    expect(f.sent()).toEqual([]);
    expect(fs.readdirSync(f.dir)).toEqual([]);
  });

  it('fills in the only open request, masks secrets and closes it when done', async () => {
    const f = setup();
    f.work.note('c-1', 5, payload());
    begin(f);
    const { status, body } = await f.work.answer(f.session, { roomId: 'r', state: 'done', text: 'Done. private-value', item: 12 });
    expect(status).toBe(200);
    expect(body.redacted).toBe(true);
    expect(f.sent().at(-1)).toEqual({ method: 'POST', url: '/chat-work/cw_1/answer', idemKey: expect.any(String), convo_id: 'c-1', state: 'done', text: 'Done. [redacted]', item: 12 });
    const after = await f.work.answer(f.session, { state: 'done', text: 'Again' });
    expect(after.status).toBe(404);
    expect(f.sent()).toHaveLength(2);
  });

  it('asks which request when two are open, and never guesses', async () => {
    const f = setup();
    f.work.note('c-1', 5, payload('cw_1'));
    f.work.note('c-1', 6, payload('cw_2'));
    f.work.begun(f.session, [userMessageCause('c-1', 5), userMessageCause('c-1', 6)]);
    const { status, body } = await f.work.answer(f.session, { state: 'done', text: 'x' });
    expect(status).toBe(400);
    expect(body.error).toContain('cw_1');
    expect(body.error).toContain('cw_2');
    expect((await f.work.answer(f.session, { state: 'done', text: 'x', work_id: 'cw_2' })).status).toBe(200);
    expect(f.sent().at(-1).url).toBe('/chat-work/cw_2/answer');
    // The one that still waits in the queue is not the one being answered.
    const g = setup();
    g.work.note('c-1', 5, payload('cw_1'));
    begin(g);
    g.work.note('c-1', 6, payload('cw_2'));
    await g.work.answer(g.session, { state: 'done', text: 'x' });
    expect(g.sent().at(-1).url).toBe('/chat-work/cw_1/answer');
  });

  it('does not offer another session’s request', async () => {
    const f = setup();
    f.work.note('c-1', 5, payload());
    begin(f);
    expect((await f.work.answer({ convo: 'c-2' }, { state: 'done', text: 'x' })).status).toBe(404);
    expect((await f.work.answer({ convo: null }, { state: 'done', text: 'x', work_id: 'cw_1' })).status).toBe(404);
  });

  it('still knows its requests after a restart', async () => {
    const f = setup();
    f.work.note('c-1', 5, payload());
    begin(f);
    await settled();
    expect(fs.statSync(path.join(f.dir, 'chat-work.json')).mode & 0o777).toBe(0o600);
    const g = setup({ dir: f.dir });
    expect((await g.work.answer(g.session, { state: 'done', text: 'x' })).status).toBe(200);
    expect(g.sent()[0].url).toBe('/chat-work/cw_1/answer');
    expect((await setup({ dir: f.dir }).work.answer(f.session, { state: 'done', text: 'x' })).status).toBe(404);
  });

  it('forgets a request after seven days', async () => {
    const f = setup({ now: () => 1000 });
    f.work.note('c-1', 5, payload());
    const g = setup({ dir: f.dir, now: () => 1000 + 7 * 86400_000 });
    expect((await g.work.answer(g.session, { state: 'done', text: 'x' })).status).toBe(404);
  });

  it.each([
    [{ state: 'started' }], [{ state: 'finished', text: 'x' }], [{ state: 'done' }], [{ state: 'question', text: '  ' }], [{ state: 'done', text: 7 }],
    [{ state: 'done', text: 'x', item: 1.5 }], [{ state: 'done', text: 'x', item: '../x' }], [{ state: 'done', text: 'x', work_id: 'a/b' }], [{ state: 'done', text: 'x', to: 'peer' }],
  ])('refuses %j before it leaves the bridge', async data => {
    const f = setup();
    f.work.note('c-1', 5, payload());
    begin(f);
    expect((await f.work.answer(f.session, data)).status).toBe(400);
    expect(f.sent().map(frame => frame.state)).toEqual(['started']);
  });

  it('sends nothing when the text cannot be checked for secrets', async () => {
    const f = setup({ redact: () => { throw new Error('private-value'); } });
    f.work.note('c-1', 5, payload());
    const { status, body } = await f.work.answer(f.session, { state: 'done', text: 'private-value' });
    expect(status).toBe(503);
    expect(body.error).not.toContain('private-value');
    expect(f.sent()).toEqual([]);
  });

  it('retries a lost answer with the same key', async () => {
    const f = setup({ answers: [{ status: 0, data: {} }, { status: 502, data: {} }] });
    f.work.note('c-1', 5, payload());
    expect((await f.work.answer(f.session, { state: 'done', text: 'x' })).status).toBe(200);
    expect(f.sent()).toHaveLength(3);
    expect(new Set(f.sent().map(frame => frame.idemKey)).size).toBe(1);
  });

  it('keeps a request open when the journal cannot be reached', async () => {
    const f = setup({ answers: Array(3).fill({ status: 0, data: {} }) });
    f.work.note('c-1', 5, payload());
    expect((await f.work.answer(f.session, { state: 'done', text: 'x' })).status).toBe(503);
    expect((await f.work.answer(f.session, { state: 'done', text: 'x' })).status).toBe(200);
    expect(new Set(f.sent().map(frame => frame.idemKey)).size).toBe(1);
  });

  it.each(['closed', 'ended'])('stops reporting on a request that is %s', async detail => {
    const f = setup({ answers: [{ status: 409, data: { error: 'conflict', detail } }] });
    f.work.note('c-1', 5, payload());
    const { status, body } = await f.work.answer(f.session, { state: 'done', text: 'x' });
    expect(status).toBe(409);
    expect(body.error).toMatch(/closed|ended/);
    expect((await f.work.answer(f.session, { state: 'done', text: 'x' })).status).toBe(404);
  });

  it('tells the person when the session could not take the request', async () => {
    const f = setup();
    f.work.note('c-1', 5, payload());
    await f.work.refused('c-1', 5);
    expect(f.sent()).toEqual([{ method: 'POST', url: '/chat-work/cw_1/answer', idemKey: expect.any(String), convo_id: 'c-1', state: 'failed' }]);
  });
});

describe('the tool in a work session', () => {
  async function listed(env, args = []) {
    const client = new Client({ name: 'test', version: '1' });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [new URL('../ask-user.js', import.meta.url).pathname, ...args], stderr: 'pipe',
        env: { PATH: process.env.PATH, HOME: os.tmpdir(), BRIDGE_ROOM_ID: 'r', BRIDGE_API_URL: 'http://127.0.0.1:1', ...env },
      }));
      return (await client.listTools()).tools;
    } finally { await client.close(); }
  }

  it('is there with the switch, and the only difference', async () => {
    const [plain, wide] = [await listed({}), await listed({ BRIDGE_CHAT_WORK: '1' })];
    expect(wide.filter(tool => tool.name !== 'chat_work_answer')).toEqual(plain);
    const tool = wide.find(entry => entry.name === 'chat_work_answer');
    expect(plain.some(entry => entry.name === 'chat_work_answer')).toBe(false);
    expect(tool.description).toContain('Only your user sees');
    expect(tool.description).toContain('attach only the file that was asked for');
    expect(tool.inputSchema.properties.state.enum).toEqual(['progress', 'question', 'done', 'failed']);
    expect(tool.inputSchema.additionalProperties).toBe(false);
    // The chat agent never has it.
    expect((await listed({ BRIDGE_CHAT_WORK: '1' }, ['--people-chat', '--people-chat-work'])).map(entry => entry.name)).not.toContain('chat_work_answer');
  });

  it('is switched on by the bridge’s own setting alone', () => {
    const claude = baseEnv => buildClaudeSpawnEnv({ baseEnv, roomId: 'r', convoId: 'c', apiPort: 9802 }).BRIDGE_CHAT_WORK;
    expect(claude({ PATH: '/bin', MATRON_PEOPLE_CHAT_WORK: '1' })).toBe('1');
    expect(claude({ PATH: '/bin' })).toBeUndefined();
    expect(claude({ PATH: '/bin', BRIDGE_CHAT_WORK: '1' })).toBeUndefined();
    const codex = options => codexMcpConfig({ baseConfig: { mcpServers: { 'ask-user': { command: 'node', args: ['./ask-user.js'] }, other: { command: 'x', args: [] } } }, bridgeDir: '/bridge', roomId: 'r', apiPort: 9802, ...options }).mcp_servers;
    expect(codex({ chatWork: true })['ask-user'].env.BRIDGE_CHAT_WORK).toBe('1');
    expect(codex({ chatWork: true }).other.env).not.toHaveProperty('BRIDGE_CHAT_WORK');
    expect(codex({})['ask-user'].env).not.toHaveProperty('BRIDGE_CHAT_WORK');
  });
});

it('is closed in a turn another person started', async () => {
  for (const turn of [
    { person: 'priya', roomId: 'room_1', role: 'owner', mission: { id: 'mi_1', num: 4 } },
    { person: 'priya', item: { id: 'it_1' }, role: 'guest', contribute: true, mission: { id: 'mi_1', num: 4 } },
    { peopleChat: { link_id: 'pr_sample', agent_ref: 'a' }, work: true }, { review: { itemId: 'it_1' }, person: 'priya' },
  ]) {
    expect(foreignRouteAllowed(turn, '/chat-work-answer', { room_id: 'pr_sample' })).toBe(false);
    expect((await decideForeignCall({ turn, toolName: 'mcp__ask-user__chat_work_answer', toolInput: { state: 'done', text: 'x' } })).decision).toBe('deny');
  }
  const f = setup();
  f.work.note('c-1', 5, payload());
  expect((await f.work.answer({ convo: 'c-1', foreignTurn: { person: 'priya' } }, { state: 'done', text: 'x' })).status).toBe(403);
  expect(f.sent()).toEqual([]);
});

describe('a request that was lost', () => {
  const failed = (reason, seq = 5, id = 'cw_1') => ({ method: 'POST', url: `/chat-work/${id}/answer`, idemKey: `lost:${id}:${seq}`, convo_id: 'c-1', state: 'failed', reason });
  const waiting = (...rows) => ({ status: 200, data: { work: rows.map(([work_id, request_seq, begun = false]) => ({ work_id, convo_id: 'c-1', state: begun ? 'started' : 'busy', begun, request_seq })) } });

  it('is told at once when it leaves the queue or its session ends, and only once', async () => {
    const f = setup();
    f.work.note('c-1', 5, payload());
    f.work.note('c-1', 6, payload('cw_2'));
    f.work.note('c-2', 7, payload('cw_3'));
    void f.work.dropped('c-1', 5);
    void f.work.ended('c-1');
    void f.work.ended('c-1');
    await settled();
    expect(f.sent()).toEqual([failed('stopped'), failed('stopped', 6, 'cw_2')]);
    // The session is not told that it can still answer it.
    expect((await f.work.answer(f.session, { state: 'done', text: 'x' })).status).toBe(404);
  });

  it('counts the running turn as lost with its session, but no question and no finished turn', async () => {
    const f = setup();
    for (const [index, id] of ['cw_1', 'cw_2', 'cw_3'].entries()) { f.work.note('c-1', 5 + index, payload(id)); begin(f, 5 + index); }
    await f.work.answer(f.session, { state: 'question', text: 'Which?', work_id: 'cw_2' });
    f.request.mockClear();
    // cw_1's turn is over; it got its "left no answer" from the journal.
    void f.work.ended('c-1', [userMessageCause('c-1', 6), userMessageCause('c-1', 7)]);
    await settled();
    expect(f.sent()).toEqual([failed('stopped', 7, 'cw_3')]);
  });

  it('is told before a restart, for every session, without holding the restart up', async () => {
    const f = setup();
    f.work.note('c-1', 5, payload());
    begin(f);
    f.work.note('c-1', 6, payload('cw_2'));
    await settled();
    f.request.mockClear();
    await f.work.restarting([[userMessageCause('c-1', 5)]]);
    expect(f.sent()).toEqual([failed('restarted'), failed('restarted', 6, 'cw_2')]);
    const slow = setup({ request: vi.fn(() => new Promise(() => {})) });
    slow.work.note('c-1', 5, payload());
    await slow.work.restarting([]);
  });

  it('leaves the running request of a chat that carries on by itself, and its answer still counts', async () => {
    const f = setup();
    f.work.note('c-1', 5, payload());
    begin(f);
    f.work.note('c-1', 6, payload('cw_2'));
    f.work.note('c-2', 7, payload('cw_3'));
    f.work.begun({ convo: 'c-2' }, [userMessageCause('c-2', 7)]);
    await settled();
    f.request.mockClear();
    await f.work.restarting([[userMessageCause('c-1', 5)], [userMessageCause('c-2', 7)]], convo => convo === 'c-1');
    expect(f.sent()).toEqual([failed('restarted', 6, 'cw_2'), { ...failed('restarted', 7, 'cw_3'), convo_id: 'c-2' }]);
    const g = setup({ dir: f.dir, answers: [waiting(['cw_1', 5, true])], carriesOn: async convo => convo === 'c-1' });
    await g.work.reconcile(7);
    expect(g.sent()).toHaveLength(1);
    expect((await g.work.answer(g.session, { state: 'done', text: 'x' })).status).toBe(200);
    expect(g.sent().at(-1).url).toBe('/chat-work/cw_1/answer');
    // One that had not begun is not part of what carries on.
    const h = setup({ dir: f.dir, answers: [waiting(['cw_2', 6])], carriesOn: () => true });
    await h.work.reconcile(7);
    expect(h.sent().slice(1)).toEqual([failed('restarted', 6, 'cw_2')]);
  });

  it('waits in every round for a request that may still be on its way', async () => {
    const waits = [];
    const f = setup({ answers: [waiting(['cw_1', 7]), waiting(['cw_1', 7], ['cw_2', 8]), waiting(['cw_2', 8]), waiting(['cw_2', 8])],
      wait: ms => ms >= 30_000 ? new Promise(resolve => waits.push(resolve)) : Promise.resolve() });
    const lostOnes = () => f.sent().filter(frame => frame.method === 'POST');
    await f.work.reconcile(6);
    expect(lostOnes()).toEqual([]);
    waits.shift()();
    await vi.waitFor(() => expect(lostOnes()).toEqual([failed('restarted', 7)]));
    // cw_2 came in meanwhile: this round and a new connection both wait for it.
    await f.work.reconcile(6);
    await settled();
    expect(lostOnes()).toHaveLength(1);
    expect(waits.length).toBeGreaterThan(0);
  });

  it('asks after a restart which ones are open, also without notes of its own', async () => {
    const f = setup({ answers: [waiting(['cw_1', 5, true], ['cw_2', 6])] });
    await f.work.reconcile(6);
    expect(f.request.mock.calls[0].slice(0, 2)).toEqual(['GET', '/chat-work']);
    expect(f.sent().slice(1)).toEqual([failed('restarted'), failed('restarted', 6, 'cw_2')]);
  });

  it('leaves alone what this process holds or is about to get', async () => {
    let release;
    const f = setup({ answers: [waiting(['cw_1', 5], ['cw_2', 7], ['cw_3', 8]), waiting(['cw_2', 7], ['cw_3', 8])],
      wait: ms => ms >= 30_000 ? new Promise(resolve => { release = resolve; }) : Promise.resolve() });
    f.work.note('c-1', 5, payload());
    await f.work.reconcile(6);
    expect(f.sent()).toHaveLength(1);
    // One of the two later ones arrives with the missed events, one never does.
    f.work.note('c-1', 7, payload('cw_2'));
    release();
    await vi.waitFor(() => expect(f.sent().slice(1).filter(frame => frame.method === 'POST')).toEqual([failed('restarted', 8, 'cw_3')]));
  });

  it('says it again when the journal was away, with the same key', async () => {
    const away = { status: 0, data: null };
    const f = setup({ answers: [away, away, away, waiting(['cw_1', 5])] });
    f.work.note('c-1', 5, payload());
    await f.work.dropped('c-1', 5);
    f.request.mockClear();
    await f.work.reconcile(6);
    expect(f.sent().slice(1)).toEqual([failed('stopped')]);
  });

  it('does nothing with the switch off or with an older journal', async () => {
    const off = setup({ enabled: false });
    await off.work.reconcile(6);
    await off.work.restarting([]);
    await off.work.ended('c-1');
    expect(off.request).not.toHaveBeenCalled();
    const older = setup({ answers: [{ status: 404, data: {} }] });
    await older.work.reconcile();
    expect(older.request).toHaveBeenCalledTimes(1);
  });
});

describe('a request for the session behind the chat itself', () => {
  const ask = (work_id = 'cw_1', more = {}) => ({ v: 2, work_id, chat_id: 'pr_sample', by: 'me', ...more });
  const both = { versions: [1, 2] };

  it('is taken only where such sessions run, and is no business of chat_work_answer', async () => {
    expect(setup().work.note('c-1', 5, ask())).toBe(false);
    expect(setup({ versions: [2] }).work.note('c-1', 5, payload())).toBe(false);
    const f = setup(both);
    expect(f.work.note('c-1', 5, ask())).toBe(true);
    begin(f);
    expect(f.work.requests('c-1')).toMatchObject([{ id: 'cw_1', by: 'me', begun: true }]);
    expect((await f.work.answer(f.session, { state: 'done', text: 'x' })).status).toBe(404);
    expect((await f.work.answer(f.session, { state: 'done', text: 'x', work_id: 'cw_1' })).status).toBe(404);
    expect(f.sent().map(sent => sent.state)).toEqual(['started']);
  });

  it('is closed once the journal knows how it ended', async () => {
    const f = setup(both);
    f.work.note('c-1', 5, ask());
    begin(f);
    await f.work.finish(['cw_1', 'cw_other'], 'no_answer');
    await f.work.finish(['cw_1'], 'done');
    expect(f.sent().slice(1)).toEqual([{ method: 'POST', url: '/chat-work/cw_1/answer', idemKey: expect.any(String), convo_id: 'c-1', state: 'no_answer' }]);
    expect(f.work.requests('c-1')).toEqual([]);
  });

  it('is told again after a lost answer, by the next process too, and never as lost', async () => {
    const f = setup({ ...both, answers: Array(4).fill({ status: 0, data: {} }) });
    f.work.note('c-1', 5, ask());
    begin(f);
    await settled();
    f.request.mockImplementation(async () => ({ status: 0, data: {} }));
    await f.work.finish(['cw_1'], 'done');
    await f.work.restarting([[userMessageCause('c-1', 5)]]);
    const next = setup({ ...both, dir: f.dir });
    next.request.mockImplementation(async method => (method === 'GET' ? { status: 200, data: { work: [{ work_id: 'cw_1', convo_id: 'c-1', request_seq: 5, begun: true }] } } : { status: 200, data: {} }));
    await next.work.reconcile(9);
    const last = f.sent().at(-1);
    expect(last.state).toBe('done');
    expect(next.sent().slice(1)).toEqual([last]);
  });

  it('hands on the sessions the journal still has', async () => {
    const onSessions = vi.fn();
    const f = setup({ ...both, onSessions });
    f.request.mockImplementation(async () => ({ status: 200, data: { work: [] } }));
    await f.work.reconcile(9);
    expect(onSessions).not.toHaveBeenCalled();
    f.request.mockImplementation(async () => ({ status: 200, data: { work: [], sessions: [{ chat_id: 'pr_1', convo_id: 'c-1' }] } }));
    await f.work.reconcile(9);
    expect(onSessions).toHaveBeenCalledWith([{ chat_id: 'pr_1', convo_id: 'c-1' }]);
  });
});
