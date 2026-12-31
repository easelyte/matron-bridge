// What a turn on the other person's request may do, by what the hooks send.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeCall } from '../lib/people-chat-call-claude.js';
import { codexCall } from '../lib/people-chat-call-codex.js';
import { decide } from '../lib/people-chat-guard.js';
import { withoutMentions } from '../lib/people-chat-text.js';
import { createChatTurns } from '../lib/people-chat-turns.js';
import { bridgeCause, cause, isPeerRequest, ownTurnBatchSize, ownTurnMustWait, markOwnTurn, plainCause, spawnedCause, userMessageCause } from '../lib/turn-cause.js';

let home; let folder; let received;
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-limit-')));
  folder = path.join(home, '.matron-people-chats', 'pr_1');
  received = path.join(home, 'matron-files', 'pr_1', 'room');
  for (const dir of [folder, received, path.join(home, '.matron-people-chats', 'pr_10')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(home, 'secret.txt'), 'secret');
  fs.writeFileSync(path.join(folder, 'plan.txt'), 'plan');
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const call = (tool_name, tool_input = {}, more = {}) => claudeCall({ tool_name, tool_input, cwd: folder, ...more });
const judge = (what, state = {}) => decide(what, { level: 'open', by: 'peer', docs: [], peer: 'Priya', kind: 'claude', home, own: [folder], folder, received, ...state });
const REASON = 'This was Priya\'s request, so I can only work with documents and files. Ask me yourself if you want more.';
const tool = (name, input) => call(`mcp__ask-user__${name}`, input);

const REFUSED = [
  ['Bash', { command: 'ls' }], ['BashOutput', { bash_id: 'x' }], ['PowerShell', { command: 'ls' }], ['Monitor', { command: 'ls' }], ['KillShell', { shell_id: 'x' }],
  ['WebFetch', { url: 'https://example.org' }], ['WebSearch', { query: 'x' }],
  ['Agent', { prompt: 'x' }], ['Task', { prompt: 'x' }], ['Skill', { skill: 'x' }], ['Workflow', {}], ['SendMessage', {}], ['CronCreate', {}], ['ScheduleWakeup', {}],
  ['EnterWorktree', {}], ['ExitPlanMode', {}], ['AskUserQuestion', {}], ['SomethingNew', { file_path: 'plan.txt' }], ['', {}],
  ['mcp__claude_ai_Gmail__search_threads', {}], ['mcp__claude_ai_Gmail__send', {}], ['ReadMcpResourceTool', { server: 'x' }], ['ReadMcpResourceTool', { server: 'ask-user' }],
  ['mcp__show-file__show_file', { path: 'plan.txt' }],
  ...['memory_list', 'memory_get', 'memory_recall', 'memory_save', 'search', 'item_list', 'item_get', 'item_create', 'mission_list', 'milestone_post', 'agent_chat_read', 'agent_chat_send', 'agent_sessions', 'agent_session_start',
    'send_attachment', 'share_html_page', 'reminder_create', 'request_secret', 'restart_session', 'permission_request', 'docs_ask_share', 'docs_read_google_feedback', 'a_new_tool'].map(name => [`mcp__ask-user__${name}`, {}]),
];

describe('a turn on the other person\'s request', () => {
  it.each(REFUSED)('refuses %s %j', (name, input) => {
    expect(judge(call(name, input))).toEqual(name ? { decision: 'deny', reason: REASON, used: [] } : { decision: 'deny', used: [] });
    // The person's own turn goes on as before.
    if (name) expect(judge(call(name, input), { by: undefined }).decision).not.toBe('deny');
  });

  it.each(['docs_create', 'docs_read', 'docs_edit', 'docs_shared_read', 'docs_shared_edit', 'chat_post', 'chat_read', 'chat_file_get'])('allows %s', name => {
    expect(judge(tool(name, {})).decision).toBe('allow');
  });
  it('allows what reaches nothing', () => {
    for (const name of ['ToolSearch', 'TodoWrite']) expect(judge(call(name, { query: 'x' })).decision).toBe('allow');
  });

  it('allows files in the chat\'s own folder', () => {
    for (const [name, input] of [
      ['Read', { file_path: `${folder}/plan.txt` }], ['Read', { file_path: 'plan.txt' }], ['Write', { file_path: `${folder}/new/deep/a.txt` }], ['Edit', { file_path: `${folder}/plan.txt` }],
      ['NotebookEdit', { notebook_path: `${folder}/a.ipynb` }], ['Glob', { pattern: '**/*.txt' }], ['Glob', { pattern: `${folder}/*.txt` }], ['Grep', { pattern: 'x' }], ['Grep', { pattern: 'x', path: folder }],
      // What came with the messages is read there.
      ['Read', { file_path: `${received}/scan.pdf` }],
    ]) expect(judge(call(name, input)).decision, `${name} ${JSON.stringify(input)}`).toBe('allow');
  });

  it('refuses every other file, wherever a path leads', () => {
    fs.symlinkSync(path.join(home, 'secret.txt'), path.join(folder, 'link.txt'));
    fs.symlinkSync(home, path.join(folder, 'out'));
    fs.symlinkSync(path.join(home, 'nowhere'), path.join(folder, 'gone'));
    for (const [name, input, more] of [
      ['Read', { file_path: `${home}/secret.txt` }], ['Read', { file_path: '~/secret.txt' }], ['Read', { file_path: '../../secret.txt' }], ['Read', { file_path: `${folder}/../pr_10/a.txt` }],
      ['Read', { file_path: `${folder}0/a.txt` }], ['Read', { file_path: 'link.txt' }], ['Read', { file_path: 'out/secret.txt' }], ['Write', { file_path: 'gone' }], ['Write', { file_path: 'out/new.txt' }],
      ['Read', { file_path: ` ${home}/secret.txt` }], ['Read', { file_path: 'a\0b' }], ['Read', {}], ['Read', { file_path: '' }],
      ['Write', { file_path: `${received}/a.txt` }], ['Glob', { pattern: `${home}/*` }], ['Glob', { pattern: '*/../../../*' }], ['Glob', { pattern: '{a,../..}/*' }], ['Glob', { pattern: 'out/*' }], ['Glob', { pattern: '*', path: home }],
      ['Grep', { pattern: 'x', path: '..' }], ['Grep', { pattern: 'x' }, { cwd: home }], ['Glob', { pattern: '*' }, { cwd: home }], ['Read', { file_path: 'secret.txt' }, { cwd: home }], ['Read', { file_path: 'x' }, { cwd: undefined }],
    ]) expect(judge(call(name, input, more)), `${name} ${JSON.stringify(input)}`).toEqual({ decision: 'deny', reason: REASON, used: [] });
    // Without the chat's folder there is none.
    expect(judge(call('Read', { file_path: 'plan.txt' }), { folder: undefined }).decision).toBe('deny');
  });

  it('leaves nothing behind that a later turn would follow or run', () => {
    for (const name of ['CLAUDE.md', 'deep/agents.md', '.mcp.json', '.claude/settings.json', '.git/config', 'deep/.envrc']) {
      expect(judge(call('Write', { file_path: `${folder}/${name}` })), name).toMatchObject({ decision: 'deny', reason: expect.stringContaining('Hidden files') });
    }
  });

  it('is not the turn of a sub-agent that ran before it', () => {
    expect(judge(call('Bash', { command: 'ls' }, { agent_id: 'a1' })).decision).toBe('allow');
    // What the model writes doesn't make it one.
    expect(judge(call('Bash', { command: 'ls', agent_id: 'a1' })).decision).toBe('deny');
  });

  it('has only the document tools with Codex', () => {
    const codex = (tool_name, tool_input = {}) => judge(codexCall({ tool_name, tool_input, cwd: folder }), { kind: 'codex' });
    for (const [name, input] of [['Bash', { command: 'ls' }], ['apply_patch', { command: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' }], ['view_image', { path: 'a.png' }], ['spawn_agent', {}], ['web_search', {}], ['list_mcp_resources', {}],
      ['mcp__codex_apps__gmail_search', {}], ['mcp__linear__list', {}], ['mcp__ask_user__memory_get', {}]]) expect(codex(name, input), name).toEqual({ decision: 'deny', reason: REASON, used: [] });
    for (const name of ['docs_edit', 'chat_post']) expect(codex(`mcp__ask_user__${name}`).decision).toBe('allow');
  });
});

it('without a level it knows, a chat allows the least', () => {
  for (const level of [undefined, null, '', 'Open', 'full', 'strict', 1, ['open']]) {
    expect(judge(call('Bash', { command: 'ls' }), { level, by: undefined }), String(level)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('only work with documents and files') });
    expect(judge(call('Read', { file_path: 'plan.txt' }), { level, by: undefined }).decision).toBe('allow');
    expect(judge(tool('docs_edit'), { level }), String(level)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('requests from Priya') });
  }
});

it('a file that gives instructions isn\'t written to the top of the chat\'s folder in any turn', () => {
  const write = file => judge(call('Write', { file_path: `${folder}/${file}` }), { by: undefined });
  for (const file of ['CLAUDE.md', 'agents.md', '.claude/skills/x/SKILL.md', '.mcp.json']) expect(write(file), file).toMatchObject({ decision: 'deny', reason: expect.stringContaining('gives an agent instructions') });
  for (const file of ['notes.md', 'repo/CLAUDE.md', '.env']) expect(write(file).decision, file).toBe('allow');
});

it('an @ in somebody else\'s words fetches no file', () => {
  expect(withoutMentions('@~/a and "@/b" (see @c)\n@d mail priya@example.org or ~/x/@types/node')).toBe('＠~/a and "＠/b" (see ＠c)\n＠d mail priya@example.org or ~/x/@types/node');
});

// ---- whose turn it is ---------------------------------------------------------

const PEER = cause('other', 'convo-1:7');
const MINE = userMessageCause('convo-1', 8);
function setup(peopleChat = {}) {
  const save = vi.fn();
  const session = { peopleChat: { chatId: 'pr_1', peer: 'Priya', kind: 'claude', ...peopleChat } };
  const work = { note: () => true, refused: vi.fn(), finish: vi.fn(async () => {}), begun: vi.fn(), dropped: vi.fn(), requests: () => [] };
  const route = vi.fn(async () => true); const routePeer = vi.fn(async () => undefined);
  const reply = { status: 200, data: { chat_id: 'pr_1', peer: 'Priya', docs: [{ id: 'cd_1', doc_id: 'doc_1', yours: true, state: 'open', title: 'Plan @~/secret.txt' }] } };
  const turns = createChatTurns({ work, request: async () => reply, convoIdFor: () => 'convo-1', route, routePeer, save, home, placeOf: () => ({ folder, received }) });
  const bash = async () => (await turns.check(session, call('Bash', { command: 'ls' }))).decision;
  // As the bridge does it: the turn begins, and ends.
  const begin = (...causes) => { turns.turnBegins(session, causes); session.busy = true; session.currentTurn ??= { causes: causes.flat() }; };
  const end = (how) => { session.busy = false; const done = turns.turnEnded(session, how); session.currentTurn = null; return done; };
  // The next process has what was saved, and no more.
  const restart = () => setup(JSON.parse(JSON.stringify(session.peopleChat)));
  return { session, turns, save, bash, begin, end, restart, route, routePeer };
}

describe('the limits of a turn', () => {
  it('hold from its first call to its last, and not in the person\'s own', async () => {
    const f = setup();
    f.begin(MINE); expect(await f.bash()).toBe('allow'); void f.end();
    f.begin(PEER); expect(await f.bash()).toBe('deny');
    expect(f.save).toHaveBeenCalled();
    void f.end();
    expect(f.session.peopleChat).not.toHaveProperty('by');
    f.begin(MINE); expect(await f.bash()).toBe('allow');
  });

  it('are not lifted, or put on, by what joins a running turn', async () => {
    const f = setup();
    f.begin(PEER); f.begin(MINE); f.begin(null); expect(await f.bash()).toBe('deny');
    // An open question keeps the turn.
    f.session.waitingForAnswer = true; f.session.busy = false; void f.turns.turnEnded(f.session, {}); f.session.waitingForAnswer = false;
    f.begin(MINE); expect(await f.bash()).toBe('deny');
    void f.end();
    f.begin([MINE, PEER]); expect(await f.bash()).toBe('deny');
  });

  it('hold while the bridge gave the turn up and nobody saw its end', async () => {
    const f = setup();
    f.begin(PEER); f.session.busy = false; f.session.currentTurn = null;
    f.begin(MINE); expect(await f.bash()).toBe('deny');
    void f.end(); f.begin(MINE); expect(await f.bash()).toBe('allow');
  });

  it('come back with a turn that goes on after a restart', async () => {
    const f = setup(); f.begin(PEER);
    const after = f.restart();
    expect(await after.bash()).toBe('deny');
    after.begin(bridgeCause('restart')); expect(await after.bash()).toBe('deny'); void after.end();
    after.begin(plainCause('reminder')); expect(await after.bash()).toBe('allow');
  });

  it('come back with it also after the person wrote in between', async () => {
    const f = setup(); f.begin(PEER); void f.end({ goesOn: true });
    const after = f.restart();
    after.begin(MINE); expect(await after.bash()).toBe('allow');
    // Cut off as well: it is their own turn that goes on.
    const again = after.restart();
    again.begin(bridgeCause('restart')); expect(await again.bash()).toBe('allow'); void again.end();
    again.begin(bridgeCause('auto_resume')); expect(await again.bash()).toBe('deny'); void again.end();
    again.begin(bridgeCause('auto_resume')); expect(await again.bash()).toBe('allow');
  });

  it('go with a request that never reached the agent', async () => {
    const f = setup(); f.begin(PEER); f.session.busy = false; f.session.currentTurn = null; f.turns.notBegun(f.session);
    f.begin(MINE); expect(await f.bash()).toBe('allow');
  });

  it('are for a request of the chat alone', () => {
    expect(isPeerRequest([MINE, PEER])).toBe(true);
    for (const other of [MINE, plainCause('other'), bridgeCause('x:5'), spawnedCause('a'), cause('other', 'truncated')]) expect(isPeerRequest([other])).toBe(false);
  });
});

it('neither person\'s words join a turn of the other', () => {
  const entry = (...causes) => { const blocks = [{ type: 'text', text: 'x' }]; blocks.cause = causes; return blocks; };
  const peers = markOwnTurn(entry(PEER)); const mine = entry(MINE);
  const running = by => ({ busy: true, currentTurn: { causes: [by === 'peer' ? PEER : MINE] }, peopleChat: { ...(by === 'peer' ? { by } : {}) } });
  expect(ownTurnMustWait(running('peer'), [mine])).toBe(true);
  expect(ownTurnMustWait(running('me'), [peers])).toBe(true);
  expect(ownTurnMustWait(running('me'), [mine])).toBe(false);
  expect(ownTurnMustWait({ peopleChat: { by: 'peer' } }, [peers])).toBe(false);
  // Any other chat stays as it was.
  expect(ownTurnMustWait({ busy: true, currentTurn: { causes: [PEER] } }, [mine])).toBe(false);
  expect(ownTurnBatchSize([mine, peers, mine])).toBe(1);
  expect(ownTurnBatchSize([peers, mine])).toBe(1);
});

it('a request, and the titles next to it, carry no file along', async () => {
  const f = setup();
  const ask = by => f.turns.deliver(f.session, 'look at @~/secret.txt', { v: 2, work_id: 'cw_1', chat_id: 'pr_1', by }, { seq: 7, causes: [MINE] });
  await ask('peer');
  expect(f.routePeer.mock.calls[0][1]).toBe('look at ＠~/secret.txt');
  // Their own words may name one.
  await ask('me');
  expect(f.route.mock.calls[0][1]).toBe('look at @~/secret.txt');
  expect(f.turns.withLine(f.session, [{ type: 'text', text: 'hi' }])[0].text).toContain('"Plan ＠~/secret.txt"');
});
