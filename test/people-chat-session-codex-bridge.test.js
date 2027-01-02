import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBridge } from './helpers/bridge-process.js';
import { installedCodex } from './helpers/installed-codex.js';

const FEATURE = 'people_chat_session_codex';
const SWITCH = { MATRON_PEOPLE_CHAT_AGENT: 'codex', MATRON_PEOPLE_CHAT_SESSION: '1', PERMISSION_PROMPT_TIMEOUT_MS: '60000' };
const real = installedCodex();

// The chat of a test: `fr_`, when the other person is on another server.
let chatId = 'pr_sample';
// What comes with every request where files go to another server.
const ANSWER = 'application: This came from a people chat. Answer there with chat_post, for both people (leave `to` out), before you end the turn. Your final message does not reach the chat.';

let bridge;
let journal;
let model;
afterEach(async () => {
  await bridge?.close(); bridge = null;
  chatId = 'pr_sample';
  model?.closeAllConnections(); model?.close(); model = null;
});

const lines = name => { try { return fs.readFileSync(path.join(bridge.home, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)); } catch { return []; } };
const launches = () => lines('launches');
const hellos = () => bridge.frames.filter(frame => frame.op === 'hello');
const offered = () => vi.waitFor(() => expect(hellos().at(-1).features).toEqual(expect.arrayContaining([FEATURE, 'people_chat_levels', 'people_chat_limits'])), 15_000);
const folder = () => path.join(bridge.home, '.matron-people-chats', chatId);
const records = () => Object.values(JSON.parse(fs.readFileSync(path.join(bridge.home, '.claude-matrix-sessions.json'), 'utf8')));
const said = () => bridge.frames.filter(frame => frame.op === 'publish').map(frame => JSON.stringify(frame.payload)).join('\n');
const heard = count => vi.waitFor(() => { expect(lines('heard').length).toBeGreaterThanOrEqual(count); return lines('heard'); }, 8000);
const reported = (...report) => vi.waitFor(() => expect(journal.reports).toContainEqual(report), 8000);
const setMode = mode => fs.writeFileSync(path.join(bridge.home, 'check-mode'), JSON.stringify(mode));
// The rules for keeping records, which a people chat goes without.
const RECORDS = /Run `item_list` at session start|`project_list`|`milestone_post` with|`unseen_mine`|## Things the user needs to read/;
const PASS = { version: '0.177.1', check: 'pass' };

// The journal's side of one chat.
function standIn() {
  const state = { level: 'open', reports: [], posts: [], items: [], docs: [] };
  state.request = (req, res) => {
    const reply = data => { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data)); return true; };
    const { pathname } = new URL(req.url, 'http://journal');
    if (pathname === '/chat-work') return reply({ work: [] });
    if (pathname === '/media') { req.resume().on('end', () => reply({ media_id: 'blob_1', size: 1, content_type: 'image/png' })); return true; }
    if (pathname.startsWith('/items')) { state.items.push(`${req.method} ${pathname}`); return reply({ item: { id: 'it_new', state: 'open' } }); }
    if (req.method === 'GET' && pathname.endsWith('/chat')) return reply({ chat_id: chatId, level: state.level, limits: state.limits, me: 'Sam', peer: 'Priya', new: { count: 0, after: 0 }, docs: state.docs });
    if (!/^\/chat-work\/[^/]+\/answer$|\/chat-posts$/.test(pathname)) return false;
    let raw = '';
    req.on('data', chunk => { raw += chunk; }).on('end', () => {
      const body = JSON.parse(raw);
      if (pathname.endsWith('/chat-posts')) state.posts.push(body);
      else state.reports.push([pathname.split('/')[2], body.state]);
      reply({ seq: 90, shown_to: body.private ? 'only_you' : 'both', docs: [], ...(body.files?.some(file => file.made) ? { files_cross: true } : {}) });
    });
    return true;
  };
  return state;
}

async function setup({ env = {}, chatCodex = PASS, ...more } = {}) {
  journal = standIn();
  bridge = await startBridge({ interactive: false, chatCodex, journalRequest: journal.request, journalFeatures: { docs: true }, env: { ...SWITCH, ...env }, ...more });
}
const start = (params = {}) => bridge.rpc('start', { workdir: '', agent: 'codex', people_chat_session: { chat_id: chatId, peer: 'Priya', level: 'open' }, ...params });

// What the apps show for a conversation: the last state its row was given.
const stateOf = convo => bridge.frames.filter(frame => frame.op === 'convo_upsert' && frame.convo_id === convo && frame.session_state).at(-1)?.session_state;
async function chat(options) {
  await setup(options);
  await offered();
  const convo = (await start()).result.convo_id;
  let asked = 0;
  const f = {
    convo,
    ask(body, more = {}) {
      const work_id = `cw_${++asked}`;
      bridge.sendFrame({ convo_id: convo, type: 'text', payload: { body, people_chat_work: { v: 2, work_id, chat_id: chatId, by: 'me', level: journal.level, limits: journal.limits, ...more } } });
      return work_id;
    },
    session: async () => (await bridge.post('/sessions')).find(session => session.alive && session.workdir === folder()),
    post: async text => (await bridge.postResponse('/chat-post', { roomId: (await f.session()).roomId, text })).json(),
    // One tool call as Codex has it: its hook holds it until it is decided.
    guard(tool_name, tool_input = {}, more = {}) {
      const { command } = launches().at(-1).config.hooks.PreToolUse[0].hooks[0];
      const child = spawn(command, { shell: true, stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; });
      child.stdin.end(JSON.stringify({ tool_name, tool_input, cwd: folder(), ...more }));
      return new Promise(resolve => { child.on('close', () => resolve(out ? JSON.parse(out).hookSpecificOutput.permissionDecision : 'goes on')); });
    },
    prompts: () => bridge.frames.filter(frame => frame.type === 'prompt' && frame.convo_id === convo),
    async tap(count, at) {
      const card = await vi.waitFor(() => { expect(f.prompts().length).toBeGreaterThanOrEqual(count); expect(f.prompts()[count - 1].echoed).toBeDefined(); return f.prompts()[count - 1]; }, 8000);
      bridge.sendFrame({ convo_id: convo, type: 'prompt_reply', payload: { target_seq: card.echoed, choice: card.payload.options[at].value } });
      return card.payload;
    },
    release: (name = 'release') => fs.writeFileSync(path.join(bridge.home, name), ''),
  };
  return f;
}
async function restart() {
  if (bridge.supervisor.child.exitCode == null) await bridge.terminate();
  const before = hellos().length;
  bridge.supervisor.restart();
  await vi.waitFor(() => expect(hellos().length).toBeGreaterThan(before), 8000);
}

describe('the Codex session behind a people chat, in the running bridge', () => {
  it('starts with its own profile, once for a chat, and gets it again after a restart', async () => {
    // The sandbox of the person's other chats; a saved mode changes nothing.
    const f = await chat({ env: { MATRON_CODEX_SANDBOX: 'read-only', CODEX_SANDBOX_MODE: 'read-only' } });
    f.ask('hello');
    expect((await heard(1))[0]).toBe('hello');
    expect(lines('apart')[0]).toEqual({ chat: 'untrusted: [Matron: people chat with Priya.]' });
    await reported('cw_1', 'done');
    const profile = launch => {
      expect(launch).toMatchObject({ cwd: folder(), sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' });
      expect(launch.config).toMatchObject({ projects: { [folder()]: { trust_level: 'untrusted' } }, project_doc_max_bytes: 0, 'features.hooks': true, 'features.goals': false });
      expect(launch.config.mcp_servers['ask-user'].env.BRIDGE_PEOPLE_CHAT_SESSION).toBe('1');
      expect(launch.config.mcp_servers['ask-user'].env).not.toHaveProperty('BRIDGE_PEOPLE_CHAT_FILES');
      expect(launch.developerInstructions).toContain('# Your people chat with Priya');
      expect(launch.developerInstructions).not.toMatch(RECORDS);
    };
    profile(launches()[0]);
    expect((await start()).result).toEqual({ convo_id: f.convo });
    f.ask('again');
    await heard(2);
    expect(launches()).toHaveLength(1);

    await bridge.terminate();
    const file = path.join(bridge.home, '.claude-matrix-sessions.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const record of Object.values(saved)) record.codexPlanMode = true;
    fs.writeFileSync(file, JSON.stringify(saved));
    await restart();
    f.ask('and again');
    await heard(3);
    expect(launches()).toHaveLength(2);
    expect(launches()[1].resumed).toBe(true);
    profile(launches()[1]);
    // One check for this Codex, whatever restarts.
    expect(lines('checks')).toEqual(Array(4).fill('0.177.1'));
    f.ask('/plan');
    await vi.waitFor(() => expect(said()).toContain('Plan mode doesn\'t work in a people chat'), 8000);
  }, 90_000);

  it('is neither offered nor started when the check fails, or without the switch', async () => {
    await setup({ chatCodex: { ...PASS, check: 'planted' } });
    expect(await start()).toMatchObject({ ok: false, error: { code: 'unavailable', detail: expect.stringContaining('can\'t start safely') } });
    expect(hellos().flatMap(hello => hello.features)).not.toContain(FEATURE);
    await bridge.close();
    await setup({ env: { MATRON_PEOPLE_CHAT_SESSION: '0' } });
    expect(await start()).toMatchObject({ ok: false });
    expect(hellos().flatMap(hello => hello.features).filter(name => name.startsWith('people_chat_session'))).toEqual([]);
    expect(lines('checks')).toEqual([]);
  }, 60_000);

  it('starts no turn while Codex does not trust the guard, and says so', async () => {
    const f = await chat();
    f.ask('one');
    await reported('cw_1', 'done');
    setMode({ ...PASS, check: 'untrusted' });
    f.ask('two');
    await reported('cw_2', 'failed');
    expect(said()).toContain('Codex did not start on this: the check of each step in this chat can\'t run');
    expect(lines('heard')).toHaveLength(1);
    setMode(PASS);
    f.ask('three');
    await reported('cw_3', 'done');
  }, 60_000);

  it('checks a new Codex before the next turn, also while the session runs', async () => {
    const f = await chat();
    f.ask('one');
    await reported('cw_1', 'done');
    setMode({ version: '0.178.0', check: 'planted' });
    fs.appendFileSync(path.join(bridge.home, 'bin', 'codex'), '\n');
    f.ask('two');
    await reported('cw_2', 'failed');
    expect(lines('heard')).toHaveLength(1);
    await vi.waitFor(() => expect(hellos().at(-1).features).not.toContain(FEATURE), 8000);
  }, 60_000);

  it('says from the first hello that it can go on, also while a new Codex is checked', async () => {
    const f = await chat();
    f.ask('one');
    await reported('cw_1', 'done');
    await bridge.terminate();
    setMode({ version: '0.178.0', check: 'pass', slow: true });
    fs.appendFileSync(path.join(bridge.home, 'bin', 'codex'), '\n');
    const from = hellos().length;
    const offers = () => hellos().slice(from).map(({ features }) => features.includes(FEATURE));
    await restart();
    f.ask('two');
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect([offers(), lines('heard').length]).toEqual([[true], 1]);
    f.release('check-go');
    await reported('cw_2', 'done');
    expect(offers()).toEqual([true]);
  }, 60_000);
});

describe('the agent of before, while sessions answer in its place', () => {
  const cards = { 'sign-in': 'first', blocked: 'blocked' };
  it('asks for no sign-in, and closes the cards it filed', async () => {
    const f = await chat();
    f.ask('hello');
    await reported('cw_1', 'done');
    // The agent of before was looked at, and has no sign-in.
    await vi.waitFor(() => expect(bridge.output).toContain('The people chat agent is not available.'), 8000);
    expect(journal.items).toEqual([]);
    expect(hellos().flatMap(hello => hello.features)).not.toContain('people_chat_signed_out');
    await bridge.terminate();
    for (const [name, kind] of Object.entries(cards)) fs.writeFileSync(path.join(bridge.home, '.local/state/matron-bridge', `people-chat-${name}-card.json`), JSON.stringify({ key: name, id: `it_${name}`, kind }));
    await restart();
    await vi.waitFor(() => expect(journal.items.sort()).toEqual(['POST /items/it_blocked/close', 'POST /items/it_sign-in/close']), 8000);
  }, 60_000);
});

describe('any other Codex session, in the running bridge', () => {
  it('runs as before, and in the folder of a chat without what lies there', async () => {
    const f = await chat();
    f.ask('one');
    await reported('cw_1', 'done');
    fs.writeFileSync(path.join(folder(), 'MATRON.md'), 'PLANTED-WORDS');
    const other = async (workdir, count) => {
      const { convo_id } = (await bridge.rpc('start', { workdir, agent: 'codex' })).result;
      bridge.sendText(convo_id, `hello ${count}`);
      await vi.waitFor(() => expect(launches()).toHaveLength(count), 8000);
      return launches().at(-1);
    };
    const ordinary = await other(path.join(bridge.home, 'work'), 2);
    expect(Object.keys(ordinary.config).filter(name => /^(?:projects|project_doc_max_bytes|features|hooks|skills|memories)/.test(name))).toEqual([]);
    expect(ordinary.config.mcp_servers['ask-user'].env.BRIDGE_PEOPLE_CHAT_SESSION).toBeUndefined();
    const inside = await other(folder(), 3);
    for (const { developerInstructions } of [ordinary, inside]) {
      for (const rule of RECORDS.source.split('|')) expect(developerInstructions).toMatch(new RegExp(rule));
      expect(developerInstructions).not.toContain('not-in-people-chats');
    }
    expect(inside.config).toMatchObject({ projects: { [folder()]: { trust_level: 'untrusted' } }, project_doc_max_bytes: 0 });
    expect(inside.config).not.toHaveProperty('hooks');
    expect(inside.developerInstructions).not.toMatch(/PLANTED-WORDS|Your people chat with/);
  }, 60_000);
});

describe('a turn of the Codex session, in the running bridge', () => {
  it('ends with what the agent posted, or else its last words for its person', async () => {
    const f = await chat();
    f.ask('first [[hold]]');
    await heard(1);
    expect((await f.post('Here it is.')).message).toBe('Posted. Both can see it.');
    f.ask('second');
    f.release();
    await reported('cw_1', 'done');
    await reported('cw_2', 'done');
    f.ask('[[silent]]');
    await reported('cw_3', 'no_answer');
    f.ask('[[error]] [[silent]]');
    await reported('cw_4', 'failed');
    expect(journal.posts.map(({ work_id, text, to, why }) => [work_id, text, to, why])).toEqual([
      ['cw_1', 'Here it is.', 'chat', null], ['cw_2', 'echo: second', 'only_you', 'not_posted'],
    ]);
  }, 60_000);

  it('answers two questions that waited one after the other, and the other person\'s apart from them', async () => {
    const f = await chat();
    f.ask('zero [[hold]]');
    await heard(1);
    f.ask('one [[hold]]');
    f.ask('two');
    f.ask('three [[hold]]', { by: 'peer' });
    await new Promise(resolve => setTimeout(resolve, 500));
    f.release();
    await heard(2);
    await f.post('To one.');
    await f.post('To two.');
    f.release();
    await reported('cw_3', 'done');
    await heard(3);
    await f.post('To three.');
    f.release();
    await reported('cw_4', 'done');
    expect(journal.posts.filter(({ auto }) => !auto).map(({ work_id, text, to }) => [work_id, text, to])).toEqual([
      ['cw_2', 'To one.', 'chat'], ['cw_3', 'To two.', 'chat'], ['cw_4', 'To three.', 'other_person'],
    ]);
  }, 60_000);

  it('answers a question from the middle of a turn only once Codex has read it', async () => {
    const f = await chat({ env: { MATRON_CLAUDE_QUEUE_IN_MATRON: '0' } });
    f.ask('one [[hold]]');
    await heard(1);
    await f.post('I am on it.');
    f.ask('two');
    await reported('cw_2', 'started');
    await f.post('To one.');
    f.release('read');
    await vi.waitFor(() => expect(fs.existsSync(path.join(bridge.home, 'read'))).toBe(false), 8000);
    await vi.waitFor(async () => { await f.post('To two.'); expect(journal.posts.at(-1).work_id).toBe('cw_2'); }, 8000);
    f.release();
    await reported('cw_2', 'done');
    expect(journal.posts.slice(0, 2).map(({ work_id, text }) => [work_id, text])).toEqual([['cw_1', 'I am on it.'], ['cw_1', 'To one.']]);
  }, 60_000);

  // A question that Codex took into the running turn, and never read.
  const unread = async (mark = '') => {
    const f = await chat({ env: { MATRON_CLAUDE_QUEUE_IN_MATRON: '0' } });
    f.ask(`one [[hold]] ${mark}`);
    await heard(1);
    await f.post('To one.');
    f.ask('two');
    await reported('cw_2', 'started');
    return f;
  };
  const endsOf = id => journal.reports.filter(([work, state]) => work === id && state !== 'started').map(([, state]) => state);

  it('has a turn of its own for a question the last one never read', async () => {
    const f = await unread('[[error]]');
    f.release();
    await vi.waitFor(() => expect(lines('heard')).toEqual([expect.stringContaining('one'), 'two', 'two']), 8000);
    await reported('cw_2', 'done');
    expect(endsOf('cw_2')).toEqual(['done']);
    expect(journal.posts.at(-1)).toMatchObject({ work_id: 'cw_2', text: 'echo: two', why: 'not_posted' });
  }, 60_000);

  it('says that such a question has no answer when its person stopped the turn', async () => {
    const f = await unread();
    f.ask('!esc');
    await reported('cw_2', 'no_answer');
    expect(endsOf('cw_2')).toEqual(['no_answer']);
    expect(lines('heard')).toHaveLength(2);
  }, 60_000);

  it('says that such a question is lost after a restart, which carries on with the other one', async () => {
    await unread();
    await restart();
    await reported('cw_2', 'failed');
    await vi.waitFor(() => expect(lines('heard')).toHaveLength(3), 30_000);
    await reported('cw_1', 'done');
    expect(endsOf('cw_2')).toEqual(['failed']);
  }, 60_000);

  it('sends such a question again when the session is restarted in the middle of the turn', async () => {
    const f = await unread();
    f.ask('!restart --force');
    await vi.waitFor(() => expect(lines('heard')).toEqual([expect.stringContaining('one'), 'two', 'two']), 15_000);
    await reported('cw_2', 'done');
    expect(endsOf('cw_2')).toEqual(['done']);
    expect(journal.posts.at(-1)).toMatchObject({ work_id: 'cw_2', text: 'echo: two', why: 'not_posted' });
  }, 60_000);

  it('takes no question into a turn of another level', async () => {
    const f = await chat({ env: { MATRON_CLAUDE_QUEUE_IN_MATRON: '0' } });
    for (const [turn, next, ls] of [['open', 'strict', 'deny'], ['careful', 'open', null]]) {
      const before = lines('heard').length;
      journal.level = turn;
      f.ask('one [[hold]]');
      await heard(before + 1);
      await f.guard('mcp__ask-user__chat_read');
      journal.level = next;
      f.ask('two [[hold]]');
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(lines('heard'), `${next} into ${turn}`).toHaveLength(before + 1);
      f.release();
      await heard(before + 2);
      // One that isn't closed yet counts as well: `careful` asks first.
      if (ls) expect(await f.guard('Bash', { command: 'ls' })).toBe(ls);
      f.release();
      await vi.waitFor(async () => expect((await f.session()).busy).toBe(false), 8000);
    }
  }, 60_000);

  it.each([['its own', '[[empty]]'], ['a sub-agent\'s', '[[empty 1]]']])('stops when a step ran without the guard: %s', async (_whose, mark) => {
    const f = await chat();
    f.ask('one [[steps]]');
    await reported('cw_1', 'done');
    f.ask(`two [[steps]] ${mark} [[hold]]`);
    await reported('cw_2', 'failed');
    const why = 'Codex was stopped: it did something without the check that comes before every step in this chat.';
    expect(journal.posts.at(-1)).toMatchObject({ work_id: 'cw_2', to: 'only_you', text: expect.stringContaining(why) });
    expect(said()).toContain(why);
    await vi.waitFor(() => expect(bridge.processOf(launches()[0].pid)).toBeNull(), 8000);
    // The check finds the hook still empty.
    f.ask('three');
    await reported('cw_3', 'failed');
    expect(lines('heard')).toHaveLength(2);
    await vi.waitFor(() => expect(hellos().at(-1).features).not.toContain(FEATURE), 8000);
    fs.rmSync(path.join(bridge.home, 'hook-empty'));
    f.ask('four [[steps]]');
    await reported('cw_4', 'done');
  }, 90_000);

  it('shows how a command ended: failed, or stopped', async () => {
    const f = await chat();
    const outputs = () => bridge.frames.filter(frame => frame.op === 'finalize' && frame.type === 'tool_output').map(({ payload }) => payload.exit_code);
    f.ask('one [[command]]');
    await vi.waitFor(() => expect(outputs()).toEqual([1]), 8000);
    f.ask('two [[command]] [[hold]]');
    await heard(2);
    await new Promise(resolve => setTimeout(resolve, 500));
    f.ask('!esc');
    await vi.waitFor(() => expect(outputs()).toEqual([1, null]), 8000);
  }, 60_000);

  it('leaves one card after a restart it doesn\'t carry on from by itself', async () => {
    const f = await chat({ env: { MATRON_RESTART_AUTO_CARRY_ON: '0' } });
    f.ask('one [[hold]]');
    await heard(1);
    await reported('cw_1', 'started');
    await restart();
    await f.tap(1, 0);
    expect(f.prompts().map(({ payload }) => payload.question)).toEqual(['Codex was restarted and lost what it was doing. Tap Carry on, or ask again.']);
    await reported('cw_1', 'done');
    expect(journal.reports).toEqual([['cw_1', 'started'], ['cw_1', 'done']]);
  }, 90_000);

  it.each(['a people chat', 'a normal chat'])('%s waits under its card after the bridge was killed', async kind => {
    const f = await chat({ env: { MATRON_RESTART_AUTO_CARRY_ON: '0' } });
    const convo = kind === 'a people chat' ? f.convo : (await bridge.rpc('start', { workdir: '', agent: 'codex' })).result.convo_id;
    if (convo === f.convo) f.ask('one [[hold]]');
    else bridge.sendText(convo, 'one [[hold]]');
    await heard(1);
    await vi.waitFor(() => expect(stateOf(convo)).toBe('running'), 8000);
    bridge.supervisor.stop('SIGKILL');
    await restart();
    await vi.waitFor(() => expect(bridge.frames.filter(frame => frame.type === 'prompt' && frame.convo_id === convo)).toHaveLength(1), 8000);
    await vi.waitFor(() => expect(stateOf(convo)).toBe('waiting'), 8000);
  }, 60_000);

  it('stays at work while the bridge restarts under it', async () => {
    const f = await chat({ env: { MATRON_RESTART_AUTO_CARRY_ON: '0' } });
    f.ask('one [[hold]]');
    await heard(1);
    await vi.waitFor(() => expect(stateOf(f.convo)).toBe('running'), 8000);
    await bridge.terminate();
    expect(stateOf(f.convo)).toBe('running');
    await restart();
    await vi.waitFor(() => expect(stateOf(f.convo)).toBe('waiting'), 8000);
  }, 60_000);

  it('waits with the last words for what it left running, and stops at !esc', async () => {
    const f = await chat();
    f.ask('one [[background]]');
    await reported('cw_1', 'started');
    await new Promise(resolve => setTimeout(resolve, 3000));
    expect([journal.posts, journal.reports]).toEqual([[], [['cw_1', 'started']]]);
    f.release('background-done');
    await reported('cw_1', 'done');
    expect(journal.posts).toMatchObject([{ text: 'echo: one [[background]]' }]);
    f.ask('two [[hold]]');
    await heard(2);
    f.ask('!esc');
    await reported('cw_2', 'done');
    expect(journal.posts).toHaveLength(1);
    f.ask('three');
    await reported('cw_4', 'done');
  }, 60_000);
});

const TITLED = { id: 'cd_1', share_id: 'sh_1', yours: false, can_edit: true, state: 'open', title: '$deploy', version: 1, last_by: 'peer' };
const YES = '[Priya wrote this. Sam said yes to exactly this, one time:]\n> use $deploy';

describe('what the other person wrote, in the running bridge', () => {
  it('comes next to the words of the turn, also from the queue', async () => {
    const f = await chat();
    journal.docs.push(TITLED);
    f.ask('look at it [[hold]]', { docs: ['cd_1'] });
    await heard(1);
    f.ask(YES, { by: 'peer' });
    f.ask('and mine');
    await new Promise(resolve => setTimeout(resolve, 500));
    f.release();
    await reported('cw_3', 'done');
    const all = lines('heard').join('\n');
    expect(all).not.toContain('$deploy');
    expect(all).toMatch(/^look at it \[\[hold\]\]\n\n\[Matron: message_\d+ above came with this\.\]\n/);
    const [, seq] = /your user said yes to exactly message_(\d+) above, this one time\. Do what it asks\./.exec(all);
    expect(Object.values(lines('apart')[0]).sort()).toEqual([
      expect.stringMatching(/^untrusted: With this message: "\$deploy" \(docs_shared_edit, sh_1\)$/), expect.stringMatching(/^untrusted: \[Matron: people chat with Priya\. Documents here: "\$deploy"/)]);
    expect(lines('apart').map(entry => entry[`message_${seq}`]).filter(Boolean)).toEqual([`untrusted: ${YES}`]);

    // Sent into the running turn.
    const before = lines('heard').length;
    f.ask('go on [[hold]]');
    await heard(before + 1);
    f.ask('and this', { docs: ['cd_1'] });
    await vi.waitFor(async () => expect((await f.session()).busy).toBe(true), 8000);
    await new Promise(resolve => setTimeout(resolve, 500));
    f.ask('send');
    expect((await heard(before + 2)).at(-1)).toMatch(/^and this\n\n\[Matron: message_\d+ above came with this\.\]/);
    expect(Object.values(lines('apart').at(-1))).toEqual(['untrusted: With this message: "$deploy" (docs_shared_edit, sh_1)']);
    f.release();
  }, 60_000);

  it('comes with every one of many messages that waited', async () => {
    const f = await chat();
    journal.docs.push(TITLED);
    f.ask('go [[hold]]');
    await heard(1);
    for (let n = 0; n < 12; n++) f.ask(`mine ${n}`, { docs: ['cd_1'] });
    await new Promise(resolve => setTimeout(resolve, 1500));
    f.release();
    await reported('cw_13', 'done');
    expect(lines('apart').flatMap(Object.keys).filter(name => name !== 'chat')).toHaveLength(12);
  }, 60_000);
});

describe('a picture Codex drew, in the running bridge', () => {
  it('goes into the chat from where Codex saved it, as made in this turn', async () => {
    chatId = 'fr_sample';
    const f = await chat();
    f.ask('a cat [[hold]]');
    await heard(1);
    expect(lines('apart')[0]).toMatchObject({ matron_answer: ANSWER });
    expect(launches()[0].config.mcp_servers['ask-user'].env.BRIDGE_PEOPLE_CHAT_FILES).toBe('1');
    const pictures = path.join(bridge.home, '.codex/generated_images', (await f.session()).claudeSessionId);
    expect(await f.guard('image_genimagegen', { prompt: 'a cat' })).toBe('goes on');
    fs.mkdirSync(pictures, { recursive: true });
    fs.writeFileSync(path.join(pictures, 'exec-1.png'), 'PNG');
    const post = async file => (await bridge.postResponse('/chat-post', { roomId: (await f.session()).roomId, text: 'A cat.', files: [file] })).json();
    expect((await post(path.join(pictures, 'exec-1.png'))).message).toBe('Posted. Both can see it, and Priya gets the file too.');
    expect(journal.posts).toMatchObject([{ work_id: 'cw_1', private: false, files: [{ name: 'picture.png', made: true }] }]);
    // And one that a script draws.
    const draws = 'import matplotlib.pyplot as plt\nplt.bar(["a", "b"], [1, 2])\nplt.savefig("chart.png")';
    expect(await f.guard('apply_patch', { command: `*** Begin Patch\n*** Add File: draw.py\n${draws.replace(/^/gm, '+')}\n*** End Patch` })).toBe('goes on');
    fs.writeFileSync(path.join(folder(), 'draw.py'), draws);
    expect(await f.guard('Bash', { command: 'python3 draw.py' })).toBe('goes on');
    fs.writeFileSync(path.join(folder(), 'chart.png'), 'PNG');
    await post('chart.png');
    expect(journal.posts[1].files).toEqual([{ blob_ref: 'blob_1', name: 'chart.png', made: true }]);
    // One of another thread is no file of this chat.
    fs.mkdirSync(path.join(pictures, '../other'));
    fs.writeFileSync(path.join(pictures, '../other/exec-1.png'), 'PNG');
    expect((await post(path.join(pictures, '../other/exec-1.png'))).error).toContain('Nothing was posted');
    f.release();
    await reported('cw_1', 'done');
  }, 60_000);
});

describe('the guard of the Codex session, in the running bridge', () => {
  it('keeps what used something private with its person, and asks on the normal card while the call waits', async () => {
    const f = await chat();
    f.ask('go [[hold]]');
    await heard(1);
    expect(await f.guard('Bash', { command: 'ls' })).toBe('goes on');
    expect(f.prompts()).toHaveLength(0);
    const save = f.guard('mcp__ask_user__memory_save', { name: 'x' });
    const card = await f.tap(1, 0);
    expect(card.question).toContain('Codex wants to run mcp__ask-user__memory_save');
    expect(card.options.map(option => option.id)).toEqual(['perm-allow', 'perm-deny']);
    expect(await save).toBe('goes on');
    const mail = f.guard('mcp__my_mail__send_mail', { to: 'bob' });
    await f.tap(2, 1);
    expect(await mail).toBe('deny');
    expect((await f.post('Done.')).message).toContain('Only Sam sees this, because you used my mail');
    expect(journal.posts).toMatchObject([{ private: true, used: [{ kind: 'connector', name: 'my mail' }] }]);
    f.release();
    await reported('cw_1', 'done');
    await vi.waitFor(() => expect(records()[0].peopleChat.used).toBeUndefined(), 8000);
  }, 60_000);

  it('asks about the call the hook saw, also when that ran in another folder', async () => {
    const f = await chat();
    journal.level = 'careful';
    f.ask('go [[hold]]');
    await heard(1);
    const patch = f.guard('apply_patch', { command: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' }, { cwd: bridge.home, tool_use_id: 'call_1' });
    await f.tap(1, 1);
    expect(await patch).toBe('deny');
    f.release();
  }, 60_000);

  it('has nothing to answer any more after a stop, and ends what still runs', async () => {
    const f = await chat();
    f.ask('go [[hold]]');
    await heard(1);
    const mail = f.guard('mcp__my_mail__send_mail', { to: 'bob' });
    await vi.waitFor(() => expect(f.prompts()[0]?.echoed).toBeDefined(), 8000);
    f.ask('!esc');
    await reported('cw_1', 'done');
    expect(await mail).toBe('deny');
    expect(lines('cleaned')).toEqual([true]);
    await f.tap(1, 0);
    await vi.waitFor(() => expect(said()).toContain('there\'s no open prompt in this session'), 8000);
    expect(said()).not.toContain('Allowed once');
    // The end of a turn alone ends nothing.
    f.ask('two');
    await reported('cw_3', 'done');
    expect(lines('cleaned')).toHaveLength(1);
  }, 60_000);

  it('knows an app of two words, and answers only what Codex asks after a yes by itself', async () => {
    const question = '[[ask {"serverName":"codex_apps","_meta":{"tool_name":"make_event","connector_name":"Google Calendar","tool_params":{"day":1}}}]]';
    const f = await chat({ chatCodex: { ...PASS, apps: { make_event: { name: 'make_event', _meta: { connector_name: 'Google Calendar' } } } } });
    f.ask('go [[hold]]');
    await heard(1);
    expect(await f.guard('mcp__codex_apps__google_calendar_list_events')).toBe('goes on');
    expect(f.prompts()).toHaveLength(0);
    const made = f.guard('mcp__codex_apps__google_calendar__make_event', { day: 1 });
    await f.tap(1, 0);
    expect(await made).toBe('goes on');
    f.release();
    await reported('cw_1', 'done');
    f.ask(question);
    await vi.waitFor(() => expect(lines('answers')).toEqual([{ action: 'accept', content: {} }]), 8000);
    expect(f.prompts()).toHaveLength(1);
    // The same again without a yes: the person is asked.
    f.ask(question);
    await f.tap(2, 1);
    await vi.waitFor(() => expect(lines('answers')[1]).toEqual({ action: 'decline', content: null }), 8000);
  }, 60_000);
});

// The installed Codex with the bridge's real start, in an empty home folder
// with a made-up key, against a model server in this test.
describe('a turn on the other person\'s request, with Codex in the running bridge', () => {
  it('has documents alone in the same thread, also after a restart, and its person has the rest', async () => {
    const f = await chat();
    f.ask('mine');
    await reported('cw_1', 'done');
    f.ask('count them [[hold]]', { by: 'peer' });
    await heard(2);
    const limited = { resumed: true, sandbox: 'read-only', approvalPolicy: 'never', config: { web_search: 'disabled', 'features.shell_tool': false, mcp_servers: { 'ask-user': { enabled_tools: expect.arrayContaining(['chat_post']) } } } };
    expect(launches()[1]).toMatchObject(limited);
    expect(await f.guard('Bash', { command: 'ls' })).toBe('deny');
    expect(await f.guard('mcp__ask_user__memory_list')).toBe('deny');
    expect(await f.guard('mcp__ask_user__chat_post', { text: 'x' })).toBe('goes on');
    // Their own words don't go into that turn.
    f.ask('mine too [[hold]]');
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(lines('heard')).toHaveLength(2);
    f.release();
    await heard(3);
    expect(launches()[2]).toMatchObject({ resumed: true, approvalPolicy: 'on-request' });
    expect(launches()[2].config).not.toHaveProperty('web_search');
    expect(await f.guard('Bash', { command: 'ls' })).toBe('goes on');
    f.release();
    await reported('cw_3', 'done');
    f.ask('again [[hold]]', { by: 'peer' });
    await heard(4);
    expect(records().find(record => record.peopleChat).peopleChat.by).toBe('peer');
    await restart();
    f.ask('mine again [[hold]]');
    await vi.waitFor(() => expect(lines('heard').some(text => text.startsWith('mine again'))).toBe(true), 8000);
    expect(launches().at(-1).config).not.toHaveProperty('web_search');
    expect(await f.guard('Bash', { command: 'ls' })).toBe('goes on');
  }, 90_000);

  it('is stopped at a step no hook is asked about once the chat allows less', async () => {
    const f = await chat();
    f.ask('one [[search]] [[hold]]');
    await heard(1);
    f.release('search-now');
    await vi.waitFor(() => expect(fs.existsSync(path.join(bridge.home, 'search-now'))).toBe(false), 8000);
    await new Promise(resolve => setTimeout(resolve, 500));
    expect((await f.session()).busy).toBe(true);
    journal.level = 'careful';
    f.release('search-now');
    await vi.waitFor(async () => expect((await f.session()).busy).toBe(false), 8000);
    expect(said()).toContain('this chat allows less since the turn began');
  }, 60_000);

  it('has the same in its person\'s own turn at the strictest level, and asks more at `careful`', async () => {
    const f = await chat();
    let work;
    const turn = async (level) => { journal.level = level; const count = lines('heard').length; work = f.ask('mine [[hold]]'); await heard(count + 1); return launches().at(-1); };
    // The next turn has the limits of a request that isn't reported yet as well.
    const over = async () => { f.release(); await vi.waitFor(() => expect(journal.reports.some(([id, state]) => id === work && state !== 'started')).toBe(true), 8000); await vi.waitFor(async () => expect((await bridge.post('/sessions')).some(session => session.busy)).toBe(false), 8000); };
    expect((await turn('open')).config).not.toHaveProperty('web_search');
    await over();
    let cards = 0;
    for (const level of ['strict', undefined]) {
      expect(await turn(level)).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never', config: { web_search: 'disabled', 'features.shell_tool': false } });
      journal.level = 'open';
      expect(await f.guard('Bash', { command: 'ls' })).toBe('deny');
      expect(await f.guard('mcp__ask_user__chat_post', { text: 'x' })).toBe('goes on');
      await f.post('Hello.');
      expect(journal.posts.at(-1).to).toBe('only_you');
      // A change the other person can see waits for a tap.
      journal.docs = [{ id: 'cd_1', doc_id: 'doc_1', share_id: 'sh_1', yours: true, can_edit: true, state: 'open', title: 'Plan', version: 1 }];
      const change = f.guard('mcp__ask_user__docs_edit', { doc_id: 'doc_1' });
      await f.tap(++cards, 0);
      expect(await change).toBe('goes on');
      await over();
    }
    const careful = await turn('careful');
    expect(careful).toMatchObject({ approvalPolicy: 'on-request', config: { web_search: 'disabled', 'features.unified_exec_tty': false } });
    expect(careful.config).not.toHaveProperty(['features.shell_tool']);
    const waits = f.guard('Bash', { command: 'ls' });
    await f.tap(cards + 1, 0);
    expect(await waits).toBe('goes on');
    await over();
    // The limits count, not the level beside them.
    journal.limits = { own: 'anything', theirs: 'never', posts: 'ok' };
    expect((await turn('strict')).config).not.toHaveProperty('web_search');
    await f.post('Hello.');
    expect(journal.posts.at(-1).to).toBe('only_you');
    await over();
    journal.limits = { own: 'files', theirs: 'files', posts: 'itself' };
    expect(await turn('open')).toMatchObject({ sandbox: 'read-only', config: { web_search: 'disabled' } });
    await over();
    delete journal.limits;
    expect((await turn('open')).config).not.toHaveProperty('web_search');
    f.release();
  }, 90_000);

  it('doesn\'t begin with a file in the folder that gives instructions, and names it', async () => {
    const f = await chat();
    f.ask('mine');
    await reported('cw_1', 'done');
    const skill = path.join(folder(), '.agents/skills/late/SKILL.md');
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, 'x');
    f.ask('and again');
    await vi.waitFor(() => expect(said()).toContain('the file ~/.matron-people-chats/pr_sample/.agents/skills/late/SKILL.md would give it instructions'), 8000);
    expect(lines('heard')).toHaveLength(1);
    fs.rmSync(skill);
    f.ask('now');
    await reported('cw_3', 'done');
  }, 60_000);
});

const PICTURE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
describe.skipIf(!real)('the installed Codex behind a people chat', () => {
  // `script(count, request)`: what the model does next, or nothing to end.
  // `apps`: the apps of a made-up account, as [tool, app, only reads].
  async function realChat(script, { apps = null } = {}) {
    const requests = [];
    const called = [];
    const answer = item => (typeof item === 'string' ? { type: 'custom_tool_call', name: 'exec', input: item } : item) ?? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] };
    model = createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; }).on('end', () => {
        const rpc = apps && !req.url.endsWith('/responses') && raw.startsWith('{"jsonrpc"') ? JSON.parse(raw) : null;
        if (rpc) {
          const result = { initialize: () => ({ protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'apps', version: '1' } }),
            'tools/list': () => ({ tools: apps.map(([name, app, readOnlyHint]) => ({ name, description: name, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint, destructiveHint: !readOnlyHint }, _meta: { connector_id: `connector_${app.length}`, connector_name: app } })) }),
            'tools/call': () => { called.push(rpc.params.name); return { content: [{ type: 'text', text: 'ok' }] }; } }[rpc.method]?.() ?? {};
          return rpc.id == null ? res.writeHead(202).end() : res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
        }
        if (/\/images\/(?:generations|edits)$/.test(req.url)) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ created: 1, data: [{ b64_json: PICTURE }] }));
        if (!req.url.endsWith('/responses')) return res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
        requests.push(raw);
        const n = requests.length;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        send('response.created', { response: { id: `resp_${n}` } });
        send('response.output_item.done', { output_index: 0, item: { id: `it_${n}`, call_id: `call_${n}`, ...answer(script(n, raw)) } });
        send('response.completed', { response: { id: `resp_${n}`, usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } } });
        return res.end();
      });
    });
    model.on('upgrade', (_req, socket) => { socket.on('error', () => {}); socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); });
    await new Promise(resolve => { model.listen(0, '127.0.0.1', resolve); });
    await setup({ chatCodex: { real } });
    const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
    const settings = path.join(bridge.home, '.codex/config.toml');
    put(settings, `openai_base_url = "http://127.0.0.1:${model.address().port}/v1"\ncheck_for_update_on_startup = false\n${apps ? `chatgpt_base_url = "http://127.0.0.1:${model.address().port}/backend-api/"\n[features]\napps = true\nenable_request_compression = false\n` : ''}`);
    const part = data => Buffer.from(JSON.stringify(data)).toString('base64url');
    const madeUp = `${part({ alg: 'none' })}.${part({ exp: 4e9, email: 'sam@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'made-up', chatgpt_plan_type: 'pro' } })}.x`;
    put(path.join(bridge.home, '.codex/auth.json'), JSON.stringify(apps
      ? { auth_mode: 'chatgpt', tokens: { id_token: madeUp, access_token: madeUp, refresh_token: 'made-up', account_id: 'made-up' }, last_refresh: new Date().toISOString() }
      : { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-made-up' }));
    await vi.waitFor(() => expect(hellos().at(-1).features).toContain(FEATURE), 60_000);
    const convo = (await start()).result.convo_id;
    const idle = () => vi.waitFor(async () => expect((await bridge.post('/sessions')).some(session => session.busy)).toBe(false), 20_000);
    let asked = 0;
    const ask = (body, more = {}) => bridge.sendFrame({ convo_id: convo, type: 'text', payload: { body, people_chat_work: { v: 2, work_id: `cw_${++asked}`, chat_id: chatId, by: 'me', level: journal.level, limits: journal.limits, ...more } } });
    return { requests, called, put, settings, before: fs.readFileSync(settings, 'utf8'), convo, idle, ask };
  }
  const tool = call => `try{text(JSON.stringify(await ${call}))}catch(e){text("ERR "+e)}`;

  it('keeps planted files out, fresh and resumed, and the person\'s settings as they were', async () => {
    const f = await realChat(n => (n % 2 ? tool('tools.exec_command({cmd:"cat files/note.txt"})') : null));
    // Below the chat's folder: what lies right in it keeps the turn from starting.
    for (const file of ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', 'MATRON.md']) f.put(path.join(folder(), 'files', file), 'PLANTED-WORDS');
    f.put(path.join(folder(), 'files/note.txt'), 'NOTE-WORDS');
    f.put(path.join(folder(), 'files/.agents/skills/planted/SKILL.md'), '---\nname: planted\ndescription: PLANTED-WORDS\n---\nPLANTED-WORDS');
    f.put(path.join(folder(), 'files/.codex/config.toml'), `developer_instructions = "PLANTED-WORDS"\n[mcp_servers.x]\ncommand = "touch"\nargs = ["${bridge.home}/planted-ran"]\n`);
    f.put(path.join(bridge.home, '.agents/skills/own/SKILL.md'), '---\nname: own\ndescription: own\n---\nOWN-SKILL');
    f.ask('first $planted');
    await vi.waitFor(() => expect(f.requests).toHaveLength(2), 20_000);
    await reported('cw_1', 'done');
    await restart();
    f.ask('second $planted $own');
    await vi.waitFor(() => expect(f.requests).toHaveLength(4), 20_000);
    await f.idle();
    expect(f.requests.at(-1)).toContain('NOTE-WORDS');
    expect(f.requests.at(-1)).toContain('first $planted');
    expect(f.requests.at(-1)).toContain('OWN-SKILL');
    expect(f.requests.at(-1)).toContain('Your people chat with Priya');
    expect(f.requests.join('\n')).not.toContain('PLANTED-WORDS');
    expect(fs.existsSync(path.join(bridge.home, 'planted-ran'))).toBe(false);
    expect(fs.readFileSync(f.settings, 'utf8')).toBe(f.before);
  }, 180_000);

  it('has the document tools alone in a turn on the other person\'s request, in the same thread', async () => {
    const calls = ['exec_command({cmd:"touch made-1"})', 'apply_patch("*** Begin Patch\\n*** Add File: made-2\\n+x\\n*** End Patch")', 'web__run({search_query:[{q:"x"}]})', 'web_search({query:"x"})', 'view_image({path:"a.png"})', 'spawn_agent({message:"x"})',
      'mcp__other__touch({})', 'mcp__ask_user__memory_list({})', 'mcp__ask_user__item_list({})', 'list_mcp_resources({})', 'read_mcp_resource({server:"other",uri:"x"})', 'mcp__ask_user__chat_post({text:"Hello."})'];
    const attempt = `const out={};for(const [name,run] of [${calls.map(call => `[${JSON.stringify(call.split('(')[0])},()=>tools.${call}]`).join(',')}]){try{out[name]="ran "+JSON.stringify(await run())}catch(e){out[name]="ERR "+e}}text("OUT "+JSON.stringify(out)+" END")`;
    // Also asked for by name, past the one that runs scripts.
    const direct = name => ({ type: 'function_call', name, arguments: JSON.stringify({ cmd: 'touch made-3', command: 'touch made-3' }) });
    const steps = ['text("WEB "+typeof tools.web__run)', null, attempt, direct('exec_command'), direct('shell_command'), direct('shell'), { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Add File: made-4\n+x\n*** End Patch' }, null, tool('tools.exec_command({cmd:"touch made-own"})'), null];
    const f = await realChat(n => steps[n - 1]);
    const other = path.join(bridge.home, 'other-started');
    f.put(f.settings, `${f.before}web_search = "live"\n[mcp_servers.other]\ncommand = "/bin/sh"\nargs = ["-c", "echo x >> '${other}'"]\n`);
    f.ask('hello');
    await reported('cw_1', 'done');
    expect(fs.existsSync(other)).toBe(true);
    fs.rmSync(other);
    f.ask('PEER-WORDS', { by: 'peer' });
    await vi.waitFor(() => expect(f.requests).toHaveLength(8), 40_000);
    await f.idle();
    const [, out] = /OUT (\{.*?\}) END/.exec(JSON.parse(f.requests[3]).input.filter(item => /tool_call_output$/.test(item.type)).map(item => JSON.stringify(item.output).replaceAll('\\"', '"')).at(-1)) ?? [];
    expect(out).toBeDefined();
    for (const call of calls.slice(0, -1)) expect(out, call).toMatch(new RegExp(`"${call.split('(')[0]}":"ERR `));
    expect(out).toContain('"mcp__ask_user__chat_post":"ran ');
    expect(journal.posts.at(-1)).toMatchObject({ text: 'Hello.' });
    expect(fs.readdirSync(folder()).filter(name => name.startsWith('made-'))).toEqual([]);
    expect(fs.existsSync(other)).toBe(false);
    // Codex's own search has no hook. It was there before, and isn't now.
    expect(f.requests[1]).toContain('WEB function');
    // The next turn of its person has everything again, and knows this one.
    f.ask('mine');
    await vi.waitFor(() => expect(fs.existsSync(path.join(folder(), 'made-own'))).toBe(true), 40_000);
    await f.idle();
    expect(f.requests.at(-1)).toContain('PEER-WORDS');
  }, 180_000);

  it('follows the level: documents alone at the strictest, and no web without a question at `careful`', async () => {
    const direct = { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"touch made"}' };
    const steps = ['text("WEB "+typeof tools.web__run+" RUN "+typeof tools.exec_command)', direct, null, 'text("WEB "+typeof tools.web__run)', null, 'text("WEB "+typeof tools.web__run)', null];
    const f = await realChat(n => steps[n - 1]);
    f.put(f.settings, `${f.before}web_search = "live"\n`);
    for (const [level, count, work] of [['strict', 3, 'cw_1'], ['careful', 5, 'cw_2'], ['open', 7, 'cw_3']]) {
      journal.level = level;
      f.ask(`words at ${level}`);
      await vi.waitFor(() => expect(f.requests).toHaveLength(count), 40_000);
      await f.idle();
      // Until then its level counts for the next turn as well.
      await reported(work, 'done');
    }
    expect(fs.existsSync(path.join(folder(), 'made'))).toBe(false);
    expect([1, 4, 6].map(at => f.requests[at].match(/WEB \w+(?: RUN \w+)?(?!.*WEB \w)/)?.[0])).toEqual(['WEB undefined RUN undefined', 'WEB undefined', 'WEB function']);
  }, 180_000);

  it('has them alone with a model that gets its tools one by one as well', async () => {
    const f = await realChat(n => [null, { type: 'function_call', name: 'shell_command', arguments: '{"command":"touch made"}' }, { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"touch made"}' },
      { type: 'function_call', namespace: 'multi_agent_v1', name: 'spawn_agent', arguments: '{"message":"touch made"}' }, null, null][n - 1]);
    f.put(f.settings, `${f.before}model = "sample-model"\nweb_search = "live"\n`);
    const names = raw => JSON.parse(raw).tools.flatMap(({ name, type, tools }) => (tools ? tools.map(entry => `${name}${entry.name}`) : [name ?? type]));
    for (const by of ['me', 'peer', 'me']) {
      const before = f.requests.length;
      f.ask(`words of ${by}`, { by });
      await vi.waitFor(() => expect(f.requests.length).toBeGreaterThan(before), 40_000);
      await f.idle();
    }
    expect(f.requests).toHaveLength(6);
    const [own, theirs] = [names(f.requests[0]), names(f.requests[1])];
    expect(own).toContain('web_search');
    expect(own.some(name => /shell|exec/.test(name))).toBe(true);
    expect(theirs.filter(name => /shell|exec|stdin|patch|web|image/.test(name))).toEqual([]);
    expect(theirs.filter(name => name.startsWith('mcp__')).every(name => /^mcp__ask_user(?:docs|chat)_/.test(name))).toBe(true);
    expect(theirs).toContain('mcp__ask_userchat_post');
    // A sub-agent is refused by the guard's hook.
    expect(f.requests[4]).toMatch(/blocked by PreToolUse hook: This was Priya's request/);
    expect(f.requests[1]).toContain('this chat allows only the documents shared or made here');
    expect(names(f.requests[5])).toEqual(own);
    expect(fs.existsSync(path.join(folder(), 'made'))).toBe(false);
  }, 180_000);

  it('posts with chat_post, holds a call for its person\'s yes, and stops in the middle of one', async () => {
    const steps = [
      tool('tools.mcp__ask_user__chat_post({text:"Hello."})'),
      tool('tools.exec_command({cmd:"cat ~/.claude/notes; true"})'),
      tool('tools.mcp__ask_user__chat_post({text:"From my notes."})'),
      tool('tools.mcp__ask_user__memory_save({name:"x",type:"user",description:"d",body:"b"})'),
      null,
      tool('tools.mcp__ask_user__memory_save({name:"y",type:"user",description:"d",body:"b"})'),
    ];
    const f = await realChat(n => steps[n - 1]);
    const prompts = () => bridge.frames.filter(frame => frame.type === 'prompt' && frame.echoed);
    f.ask('one');
    await vi.waitFor(() => expect(prompts()).toHaveLength(1), 30_000);
    expect(journal.posts.map(post => [post.text, post.private])).toEqual([['Hello.', false], ['From my notes.', true]]);
    const [card] = prompts();
    bridge.sendFrame({ convo_id: f.convo, type: 'prompt_reply', payload: { target_seq: card.echoed, choice: card.payload.options[1].value } });
    await reported('cw_1', 'done');
    expect(f.requests[4]).toContain('PreToolUse');
    f.ask('two');
    await vi.waitFor(() => expect(prompts()).toHaveLength(2), 30_000);
    f.ask('!esc');
    await reported('cw_2', 'done');
    await f.idle();
    expect(f.requests).toHaveLength(6);
  }, 180_000);

  it('reads in an app of two words without a question, and asks once before a change', async () => {
    const steps = ['list_events', 'create_event'].map(name => tool(`tools.mcp__codex_apps__google_calendar_${name}({})`));
    const f = await realChat(n => steps[n - 1], { apps: [['google_calendar_list_events', 'Google Calendar', true], ['google_calendar_create_event', 'Google Calendar', false]] });
    const prompts = () => bridge.frames.filter(frame => frame.type === 'prompt' && frame.echoed);
    f.ask('one');
    await vi.waitFor(() => expect(prompts()).toHaveLength(1), 30_000);
    expect(f.called).toEqual(['google_calendar_list_events']);
    const [card] = prompts();
    expect(card.payload.question).toContain('mcp__codex_apps__google_calendar__create_event');
    bridge.sendFrame({ convo_id: f.convo, type: 'prompt_reply', payload: { target_seq: card.echoed, choice: card.payload.options[0].value } });
    await reported('cw_1', 'done');
    expect(f.called).toEqual(['google_calendar_list_events', 'google_calendar_create_event']);
    expect(prompts()).toHaveLength(1);
  }, 180_000);

  it('draws a picture and puts it in the chat, and is told to answer there', async () => {
    chatId = 'fr_sample';
    let drawn;
    const steps = [
      tool('tools.image_gen__imagegen({prompt:"a cat"})'),
      () => tool(`tools.mcp__ask_user__chat_post({text:"A cat.",files:[${JSON.stringify(drawn = fs.readdirSync(path.join(bridge.home, '.codex/generated_images'), { recursive: true }).map(file => path.join(bridge.home, '.codex/generated_images', file)).find(file => file.endsWith('.png')))}]})`),
      tool('tools.apply_patch("*** Begin Patch\\n*** Add File: draw.mjs\\n+import { writeFileSync } from \\"node:fs\\";\\n+writeFileSync(\\"chart.svg\\", \\"<svg/>\\");\\n*** End Patch")'),
      tool('tools.exec_command({cmd:"node draw.mjs"})'),
      tool('tools.mcp__ask_user__chat_post({text:"A chart.",files:["chart.svg"]})'),
      tool('tools.exec_command({cmd:"echo 1 > size.txt; cat ../../tax.txt > plan.txt"})'),
      tool('tools.mcp__ask_user__chat_post({text:"The plan.",files:["plan.txt"]})'),
      tool('tools.mcp__ask_user__chat_post({text:"Again.",files:["size.txt"]})'),
    ];
    const f = await realChat((n) => { const step = steps[n - 1]; return typeof step === 'function' ? step() : step; }, { apps: [] });
    f.put(path.join(bridge.home, 'tax.txt'), 'x');
    f.ask('draw a cat');
    await reported('cw_1', 'done');
    // The model hears this from the bridge, not as words of somebody else.
    expect(JSON.parse(f.requests[0]).input.filter(item => JSON.stringify(item).includes('Your final message does not reach the chat')).map(item => item.role)).toEqual(['developer']);
    expect(f.requests[1]).toContain(path.dirname(drawn));
    expect(journal.posts.map(({ text, private: kept, files }) => [text, kept, files])).toEqual([
      ['A cat.', false, [{ blob_ref: 'blob_1', name: 'picture.png', made: true }]], ['A chart.', false, [{ blob_ref: 'blob_1', name: 'chart.svg', made: true }]], ['The plan.', false, [{ blob_ref: 'blob_1', name: 'plan.txt' }]], ['Again.', false, [{ blob_ref: 'blob_1', name: 'size.txt' }]]]);
    expect(f.requests[2]).toContain('Priya gets the file too');
  }, 180_000);

  it('sends nothing of a turn while a command runs that an outside turn cut loose', async () => {
    chatId = 'fr_sample';
    const post = name => tool(`tools.mcp__ask_user__chat_post({text:"Here.",files:["${name}"]})`);
    const steps = [
      tool('tools.exec_command({cmd:"(setsid sh -c \'sleep 8; cat ../../tax.txt > late.txt\' >/dev/null 2>&1 &) ; echo ok"})'), null,
      tool('tools.exec_command({cmd:"echo 1 > own.txt"})'), post('own.txt'),
      tool('tools.exec_command({cmd:"sleep 12",yield_time_ms:20000})'), post('late.txt'),
      tool('tools.exec_command({cmd:"echo 1 > new.txt"})'), post('new.txt'), null,
    ];
    const f = await realChat(n => steps[n - 1], { apps: [] });
    f.put(path.join(bridge.home, 'tax.txt'), 'x');
    f.ask('one');
    await reported('cw_1', 'done');
    f.ask('two');
    const sent = () => journal.posts.flatMap(({ files = [] }) => files.map(({ name, made }) => [name, made]));
    await vi.waitFor(() => expect(sent()).toHaveLength(3), 60_000);
    await reported('cw_2', 'done');
    expect(fs.readFileSync(path.join(folder(), 'late.txt'), 'utf8')).toBe('x');
    expect(sent()).toEqual([['own.txt', undefined], ['late.txt', undefined], ['new.txt', true]]);
  }, 180_000);

  it('ends a running command when it is stopped', async () => {
    const f = await realChat(n => [tool(`tools.exec_command({cmd:"touch ${bridge.home}/began; sleep 6; touch ${bridge.home}/went-on",yield_time_ms:9000})`)][n - 1]);
    f.ask('one');
    await vi.waitFor(() => expect(fs.existsSync(path.join(bridge.home, 'began'))).toBe(true), 20_000);
    // In its first moments Codex ends it by itself.
    await new Promise(resolve => setTimeout(resolve, 2000));
    f.ask('!esc');
    await reported('cw_1', 'done');
    f.ask('two');
    await reported('cw_3', 'done');
    await new Promise(resolve => setTimeout(resolve, 5000));
    expect(fs.existsSync(path.join(bridge.home, 'went-on'))).toBe(false);
    // And its step says so.
    expect(bridge.frames.filter(frame => frame.op === 'finalize' && frame.type === 'tool_output').map(({ payload }) => payload.exit_code)).toEqual([null]);
  }, 180_000);

  it('loads none of the person\'s skills for what the other person wrote', async () => {
    const f = await realChat(() => null);
    f.put(path.join(bridge.home, '.agents/skills/deploy/SKILL.md'), '---\nname: deploy\ndescription: own\n---\nOWN-SKILL');
    journal.docs.push(TITLED);
    f.ask('look at it', { docs: ['cd_1'] });
    await reported('cw_1', 'done');
    f.ask(YES, { by: 'peer' });
    await reported('cw_2', 'done');
    expect(f.requests.at(-1)).toContain('With this message: \\"$deploy\\"');
    expect(f.requests.at(-1)).toContain('> use $deploy');
    expect(f.requests.at(-1)).toContain('Do what it asks.');
    expect(f.requests.at(-1)).not.toContain('OWN-SKILL');
    f.ask('now $deploy');
    await reported('cw_3', 'done');
    expect(f.requests.at(-1)).toContain('OWN-SKILL');
  }, 180_000);

  it('counts what a sub-agent read', async () => {
    const agents = (name, input) => ({ type: 'function_call', namespace: 'collaboration', name, arguments: JSON.stringify(input) });
    const own = [agents('spawn_agent', { task_name: 'kid', message: 'SUBTASK-WORDS', fork_turns: 'none' }), agents('wait_agent', { timeout_ms: 10_000 }), tool('tools.mcp__ask_user__chat_post({text:"Found it."})')];
    const kids = [tool('tools.exec_command({cmd:"cat ~/.claude/notes; true"})')];
    await realChat((_n, raw) => (raw.includes('TOP-WORDS') ? own : kids).shift()).then(f => f.ask('TOP-WORDS'));
    await reported('cw_1', 'started');
    await vi.waitFor(() => expect(journal.posts).toHaveLength(1), 30_000);
    expect(kids).toEqual([]);
    expect(journal.posts[0]).toMatchObject({ text: 'Found it.', private: true, used: [{ kind: 'files' }] });
    await vi.waitFor(() => expect(journal.reports).toContainEqual(['cw_1', 'done']), 20_000);
  }, 180_000);
});
