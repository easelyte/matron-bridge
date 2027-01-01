// What a turn on the other person's request may do, by what the hooks send.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeCall, subAgents } from '../lib/people-chat-call-claude.js';
import { codexCall } from '../lib/people-chat-call-codex.js';
import { decide } from '../lib/people-chat-guard.js';
import { limitsOf, onlyReads, STRICT, strictest } from '../lib/people-chat-limit.js';
import { withoutMentions } from '../lib/people-chat-text.js';
import { createChatTurns } from '../lib/people-chat-turns.js';
import { bridgeCause, cause, isPeerRequest, ownTurnBatchSize, ownTurnMustWait, markOwnTurn, plainCause, spawnedCause, takesUp, userMessageCause } from '../lib/turn-cause.js';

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
const judge = (what, state = {}) => decide(what, { limits: limitsOf({ level: 'open', ...state }), by: 'peer', docs: [], peer: 'Priya', kind: 'claude', home, own: [folder], folder, received, ...state });
const ONLY = 'only the documents shared or made here, and reading the files of this chat: no commands, no web, no other tools. When something needs more, say so in plain words. Never suggest a restart, a flag or a browser: none of them changes it.';
const REASON = `This was Priya's request, so this chat allows ${ONLY} Your user can ask for more themselves.`;
const tool = (name, input) => call(`mcp__ask-user__${name}`, input);

const REFUSED = [
  ['Bash', { command: 'ls' }], ['BashOutput', { bash_id: 'x' }], ['PowerShell', { command: 'ls' }], ['Monitor', { command: 'ls' }], ['KillShell', { shell_id: 'x' }],
  ['WebFetch', { url: 'https://example.org' }], ['WebSearch', { query: 'x' }],
  ['Agent', { prompt: 'x' }], ['Task', { prompt: 'x' }], ['Skill', { skill: 'x' }], ['Workflow', {}], ['SendMessage', {}], ['ListAgents', {}], ['CronCreate', {}], ['ScheduleWakeup', {}],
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

  it.each(['docs_create', 'chat_post', 'chat_read', 'chat_file_get'])('allows %s', name => {
    expect(judge(tool(name, {})).decision).toBe('allow');
  });
  it('has only the documents that are shared here, or were made for the other person', () => {
    const docs = [{ yours: true, state: 'open', doc_id: 'shared', title: 'Plan' }, { yours: true, state: 'mine_only', doc_id: 'waiting', title: 'Draft' }, { yours: true, state: 'ended', doc_id: 'ended', title: 'Old' }, { yours: false, state: 'open', share_id: 'theirs', title: 'List' }];
    const at = (name, doc_id, state) => judge(tool(name, doc_id && { doc_id }), { docs, made: ['own', 'forher'], madeForPeer: ['forher'], ...state }).decision;
    for (const name of ['docs_read', 'docs_edit']) {
      expect(['shared', 'forher', 'own', 'waiting', 'ended', 'secret', 'theirs', undefined].map(id => at(name, id)), name).toEqual(['allow', 'allow', ...Array(6).fill('deny')]);
      // The person's own turn with documents alone has all that was made here.
      expect(['shared', 'forher', 'own', 'waiting', 'secret'].map(id => at(name, id, { by: undefined, level: 'strict', limits: { own: 'files', theirs: 'files', posts: 'itself' } })), name).toEqual(['allow', 'allow', 'allow', 'deny', 'deny']);
      // Nothing is known of the documents now.
      expect(['shared', 'forher'].map(id => at(name, id, { docs: null }))).toEqual(['deny', 'allow']);
    }
    for (const name of ['docs_shared_read', 'docs_shared_edit']) expect(['theirs', 'shared', 'other'].map(id => at(name, id)), name).toEqual(['allow', 'deny', 'deny']);
    expect(judge(tool('docs_read', { cursor: 'secret:20' }), { docs }).decision).toBe('deny');
  });
  it('allows what reaches nothing', () => {
    for (const name of ['ToolSearch', 'TodoWrite', 'ReportFindings']) expect(judge(call(name, { query: 'x' })).decision).toBe('allow');
  });

  it('reads files in the chat\'s own folder, and writes none', () => {
    for (const [name, input] of [
      ['Read', { file_path: `${folder}/plan.txt` }], ['Read', { file_path: 'plan.txt' }], ['Glob', { pattern: '**/*.txt' }], ['Glob', { pattern: `${folder}/*.txt` }], ['Grep', { pattern: 'x' }], ['Grep', { pattern: 'x', path: folder }],
      // What came with the messages is read there.
      ['Read', { file_path: `${received}/scan.pdf` }],
    ]) expect(judge(call(name, input)).decision, `${name} ${JSON.stringify(input)}`).toBe('allow');
    for (const [name, input] of [['Write', { file_path: `${folder}/build.sh` }], ['Edit', { file_path: `${folder}/plan.txt` }], ['NotebookEdit', { notebook_path: `${folder}/a.ipynb` }], ['Write', { file_path: `${folder}/CLAUDE.md` }]]) {
      expect(judge(call(name, input)), name).toEqual({ decision: 'deny', reason: REASON, used: [] });
      expect(judge(call(name, input), { by: undefined, level: 'strict' }).decision, name).toBe('deny');
    }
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

  it('is not the turn of a sub-agent that ran before it', () => {
    expect(judge(call('Bash', { command: 'ls' }, { agent_id: 'a1' })).decision).toBe('allow');
    // What the model writes doesn't make it one.
    expect(judge(call('Bash', { command: 'ls', agent_id: 'a1' })).decision).toBe('deny');
  });

  it('has only the document tools with Codex', () => {
    const codex = (tool_name, tool_input = {}) => judge(codexCall({ tool_name, tool_input, cwd: folder }), { kind: 'codex' });
    for (const [name, input] of [['Bash', { command: 'ls' }], ['apply_patch', { command: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' }], ['view_image', { path: 'a.png' }], ['spawn_agent', {}], ['web_search', {}], ['list_mcp_resources', {}],
      ['mcp__codex_apps__gmail_search', {}], ['mcp__linear__list', {}], ['mcp__ask_user__memory_get', {}]]) expect(codex(name, input), name).toEqual({ decision: 'deny', reason: REASON, used: [] });
    for (const name of ['docs_create', 'chat_post']) expect(codex(`mcp__ask_user__${name}`).decision).toBe('allow');
  });
});

it('without a level it knows, a chat allows the least', () => {
  for (const level of [undefined, null, '', 'Open', 'full', 'strict', 1, ['open']]) {
    expect(judge(call('Bash', { command: 'ls' }), { level, by: undefined }), String(level)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('only the documents shared or made here') });
    expect(judge(call('Read', { file_path: 'plan.txt' }), { level, by: undefined }).decision).toBe('allow');
    expect(judge(tool('docs_edit'), { level }), String(level)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('requests from Priya') });
  }
});

const OWN = `This chat allows ${ONLY} For more, your user can ask in another chat.`;
// What Codex 0.177.1 and 0.180 can list, with the names their hook gets.
const CODEX_TOOLS = [
  ['Bash', { command: 'ls' }], ['write_stdin', { session_id: 1, chars: 'ls\n' }], ['view_image', { path: 'plan.png' }], ['update_plan', {}], ['web_search', {}], ['web__run', {}], ['image_generation', {}],
  ['apply_patch', { command: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' }], ['apply_patch', { command: '*** Begin Patch\n*** Update File: ../../secret.txt\n@@\n-secret\n+x\n*** End Patch' }],
  ['list_mcp_resources', {}], ['list_mcp_resource_templates', {}], ['list_mcp_resources', { server: 'ask-user' }], ...['ask-user', 'show-file', 'linear', 'codex_apps', 'docs_read', ''].map(server => ['read_mcp_resource', { server, uri: 'docs_read' }]),
  ...['spawn_agent', 'send_message', 'followup_task', 'wait_agent', 'interrupt_agent', 'list_agents'].flatMap(name => [[name, {}], [`collaboration${name}`, {}]]),
  ['list_agent_models', {}], ['clockcurr_time', {}], ['clocksleep', {}], ['request_user_input', {}], ['request_user_input_async', {}], ['send_message_to_user_async', {}],
  ['exec', { command: 'text(1)' }], ['tool_search', {}], ['request_permissions', {}], ['mcp__codex_apps__gmail_search', {}], ['mcp__linear__list', {}], ['mcp__ask_user__item_list', {}], ['docs_read', {}], ['a_new_tool', { path: 'plan.txt' }],
];
describe('a chat at its strictest', () => {
  const strict = (what, state = {}) => judge(what, { level: 'strict', by: undefined, ...state });
  it.each(REFUSED.filter(([name]) => name))('refuses %s %j to its own person', (name, input) => {
    expect(strict(call(name, input))).toEqual({ decision: 'deny', reason: OWN, used: [] });
    expect(strict(call(name, input, { agent_id: 'a1' })).decision).toBe('deny');
  });
  it.each(CODEX_TOOLS)('refuses %s %j of Codex, whoever asked', (tool_name, tool_input) => {
    const what = codexCall({ tool_name, tool_input, cwd: folder });
    expect(strict(what, { kind: 'codex' })).toEqual({ decision: 'deny', reason: OWN, used: [] });
    expect(judge(what, { level: 'careful', kind: 'codex' })).toEqual({ decision: 'deny', reason: REASON, used: [] });
  });
  it('has the documents and the folder, also with Codex, and nothing on the other person\'s request', () => {
    const allowed = [...['docs_create', 'chat_post', 'chat_read'].map(name => tool(name)), tool('docs_edit', { doc_id: 'doc_1' }), call('Read', { file_path: 'plan.txt' })];
    for (const what of allowed) {
      expect(strict(what, { made: ['doc_1'], shared: { shared: false } }).decision).toBe('allow');
      expect(strict(what, { by: 'peer' })).toEqual({ decision: 'deny', reason: 'Your user doesn\'t let you work on requests from Priya in this chat.', used: [] });
    }
    expect(strict(codexCall({ tool_name: 'mcp__ask_user__docs_edit', tool_input: { doc_id: 'doc_1' } }), { kind: 'codex', made: ['doc_1'], shared: { shared: false } }).decision).toBe('allow');
    for (const tool_name of ['Bash', 'apply_patch', 'spawn_agent', 'mcp__linear__list']) expect(strict(codexCall({ tool_name, tool_input: { command: 'ls' }, cwd: folder }), { kind: 'codex' }).decision).toBe('deny');
    expect(strict(call('Read', { file_path: `${home}/secret.txt` })).decision).toBe('deny');
  });
});

describe('a careful chat', () => {
  const careful = (what, state = {}) => judge(what, { level: 'careful', by: undefined, ...state }).decision;
  it('asks its person before a command, the web, a connector that changes something, a start of another agent and an unknown tool', () => {
    for (const [name, input] of [['Bash', { command: 'ls' }], ['Bash', {}], ['Monitor', { command: 'ls' }], ['WebFetch', { url: 'https://example.org' }], ['WebSearch', { query: 'x' }], ['SomethingNew', {}],
      ['SomethingNew', { path: 'plan.txt' }], ['SomethingNew', { file_path: `${folder}/plan.txt` }],
      ...['agent_session_start', 'agent_chat_start', 'agent_chat_invite', 'item_handover', 'routine_create', 'routine_update', 'routine_run'].map(name => [`mcp__ask-user__${name}`, {}]),
      ['mcp__claude_ai_Gmail__send', {}]]) {
      expect(careful(call(name, input)), name).toBe('ask');
      expect(careful(call(name, input, { agent_id: 'a1' })), name).toBe('ask');
      expect(careful(call(name, input), { by: 'peer' }), name).toBe('deny');
    }
    for (const [tool_name, tool_input] of [['Bash', { command: 'ls' }], ['spawn_agent', {}], ['something_new', { path: 'a.txt' }], ['mcp__ask_user__agent_session_start', {}], ['mcp__codex_apps__gmail_search', {}], ['mcp__linear__create_issue', {}]]) expect(careful(codexCall({ tool_name, tool_input, cwd: folder }), { kind: 'codex' }), tool_name).toBe('ask');
  });
  it('is like an open one for the rest', () => {
    for (const what of [call('Read', { file_path: `${home}/secret.txt` }), call('Write', { file_path: `${folder}/new/a.txt` }), call('Edit', { file_path: 'plan.txt' }), call('Grep', { pattern: 'x' }), call('Agent', { prompt: 'x' }), call('Skill', { skill: 'x' }), call('AskUserQuestion'), call('TodoWrite'), call('ReportFindings'), call('ListAgents'),
      call('mcp__claude_ai_Gmail__search_threads'), call('ReadMcpResourceTool', { server: 'x' }), codexCall({ tool_name: 'view_image', tool_input: { path: 'a.png' }, cwd: folder }), codexCall({ tool_name: 'mcp__linear__list', tool_input: {} }),
      tool('memory_list'), tool('item_list'), tool('docs_edit'), tool('chat_post'), codexCall({ tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' }, cwd: folder })]) expect(careful(what), JSON.stringify(what)).toBe('allow');
  });
  it('asks before a file outside the chat\'s folder is written, wherever a path leads', () => {
    fs.symlinkSync(home, path.join(folder, 'out'));
    const patch = (...files) => codexCall({ tool_name: 'apply_patch', cwd: folder, tool_input: { command: `*** Begin Patch\n${files.map(file => `*** Update File: ${file}\n@@\n+x`).join('\n')}\n*** End Patch` } });
    for (const what of [...[`${home}/.zshenv`, '~/.ssh/authorized_keys', '../../secret.txt', 'out/a.txt', `${received}/a.txt`].flatMap(file => [call('Write', { file_path: file }), call('Edit', { file_path: file }), call('NotebookEdit', { notebook_path: file }), patch(file), patch('plan.txt', file)]),
      call('Write', {}), codexCall({ tool_name: 'apply_patch', cwd: folder, tool_input: { command: 'no patch' } }), codexCall({ tool_name: 'apply_patch', cwd: folder, tool_input: { command: '*** Begin Patch\n*** Update File: plan.txt\n*** Move to: ../../secret.txt\n*** End Patch' } })]) {
      expect(careful(what), JSON.stringify(what)).toBe('ask');
      expect(careful(what, { level: 'open' }), JSON.stringify(what)).toBe('allow');
    }
  });
  it('asks before an agent in the cloud, and one of the bridge\'s own tools that isn\'t known to pass', () => {
    expect(careful(call('Agent', { prompt: 'x', isolation: 'remote' }))).toBe('ask');
    expect(careful(call('Agent', { prompt: 'x', isolation: 'worktree' }))).toBe('allow');
    for (const name of ['a_new_tool', 'contact_add', 'contact_block', 'box_defaults_set', 'restart_session', 'briefing_publish', 'consent_decide', 'agent_chat_accept', 'item_accept', 'item_decline', 'session_carry_on', 'project_close', 'timeline_week_write', 'chat_work_answer']) expect(careful(tool(name, {})), name).toBe('ask');
    expect(careful(call('mcp__show-file__a_new_tool'))).toBe('ask');
    // Something another person shared is theirs too.
    expect([careful(tool('item_close', { id: 1 })), careful(tool('item_close', { id: 1, shared_by: 'Priya' }))]).toEqual(['allow', 'ask']);
  });
  it('asks before a comment on another session\'s task', () => {
    const comment = tool('item_comment', { id: 5, body: 'x' });
    expect([careful(comment), careful(comment, { ownItem: true }), careful(comment, { level: 'open' })]).toEqual(['ask', 'allow', 'allow']);
  });
});

it('words for another session of Claude are asked for at every level, and not those for a sub-agent of this one', () => {
  const agents = subAgents();
  const start = (id, name, task) => {
    agents.note({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Agent', input: { prompt: 'x', name } }] } });
    if (task) agents.note({ type: 'system', subtype: 'task_started', task_type: 'local_agent', tool_use_id: id, task_id: task });
  };
  start('t1', 'helper', 'a1b2'); start('t2', undefined, 'c3d4'); start('t3', 'failed');
  agents.note({ type: 'system', subtype: 'task_started', task_type: 'local_bash', tool_use_id: 't4', task_id: 'b9' });
  const send = (to, more) => { const what = call('SendMessage', { to, message: 'x' }, more); return ['open', 'careful'].map(level => judge(agents.has(what) ? { ...what, toOwn: true } : what, { level, by: undefined }).decision); };
  for (const to of ['helper', 'a1b2', 'c3d4']) expect(send(to), to).toEqual(['allow', 'allow']);
  for (const to of ['failed', 'other', 'b9', 'main', 'helper [ab12]', '', undefined, 5]) expect(send(to), String(to)).toEqual(['ask', 'ask']);
  // Its own agent, for a sub-agent.
  expect(send('main', { agent_id: 'a1b2' })).toEqual(['allow', 'allow']);
});

it('only reading goes on while nobody can say what the chat allows', () => {
  const at = what => judge(what, { by: undefined, offline: true });
  for (const what of [call('Read', { file_path: `${home}/secret.txt` }), call('Grep', { pattern: 'x' }), call('TodoWrite'), call('ListAgents'), tool('memory_list'), tool('item_get'), tool('chat_read'), tool('docs_read'), call('mcp__claude_ai_Gmail__search_threads'), codexCall({ tool_name: 'view_image', tool_input: { path: 'a.png' }, cwd: folder })]) {
    expect(onlyReads(what)).toBe(true); expect(at(what).decision, JSON.stringify(what)).toBe('allow');
  }
  for (const what of [call('Bash', { command: 'ls' }), call('Write', { file_path: 'a.txt' }), call('WebFetch', { url: 'https://example.org' }), call('Agent', { prompt: 'x' }), tool('docs_edit', { doc_id: 'd' }), tool('item_create'), tool('chat_post'), tool('a_new_tool'), call('mcp__claude_ai_Gmail__send'),
    codexCall({ tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' }, cwd: folder })]) expect(at(what), JSON.stringify(what)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('only reading goes on') });
});

describe('the limits', () => {
  const OPEN = { own: 'anything', theirs: 'files', posts: 'itself' };
  const CAREFUL = { ...OPEN, own: 'asks' };
  const LEAST = { own: 'files', theirs: 'never', posts: 'ok' };
  it('are the three the journal says, else those of its level, else the least', () => {
    const mix = { own: 'files', theirs: 'files', posts: 'itself' };
    expect(limitsOf({ level: 'strict', limits: { ...mix, more: 1 } })).toEqual(mix);
    for (const limits of [undefined, null, 'open', {}, { own: 'anything' }, { ...OPEN, posts: undefined }, { ...OPEN, own: 'all' }, { ...OPEN, theirs: ['files'] }, { ...OPEN, posts: true }]) {
      expect([limitsOf({ level: 'open', limits }), limitsOf({ level: 'careful', limits }), limitsOf({ level: 'strict', limits }), limitsOf({ limits })], JSON.stringify(limits)).toEqual([OPEN, CAREFUL, LEAST, LEAST]);
    }
    for (const level of ['Open', '', null, 1, ['open'], 'constructor']) expect(limitsOf({ level }), String(level)).toEqual(LEAST);
    expect([limitsOf(), STRICT]).toEqual([LEAST, LEAST]);
  });
  it('of several are the least, part by part', () => {
    expect(strictest(OPEN, CAREFUL)).toEqual(CAREFUL);
    expect(strictest({ ...OPEN, posts: 'ok' }, { ...OPEN, theirs: 'never' })).toEqual({ own: 'anything', theirs: 'never', posts: 'ok' });
    expect([strictest(OPEN), strictest(OPEN, LEAST), strictest()]).toEqual([OPEN, LEAST, LEAST]);
  });

  const MIXES = ['anything', 'asks', 'files'].flatMap(own => ['files', 'never'].flatMap(theirs => ['itself', 'ok'].map(posts => ({ own, theirs, posts }))));
  it.each(MIXES)('each count by themselves: $own / $theirs / $posts', async (limits) => {
    const all = (state) => {
      const at = what => decide(what, { limits, docs: [{ yours: true, state: 'open', doc_id: 'doc_1', title: 'Plan' }], peer: 'Priya', kind: 'claude', home, own: [folder], folder, received, shared: { shared: false }, ...state }).decision;
      return [call('Bash', { command: 'ls' }), tool('agent_session_start'), call('Read', { file_path: 'plan.txt' }), call('Read', { file_path: `${home}/secret.txt` }), tool('docs_edit', { doc_id: 'doc_1' }), tool('docs_edit', { doc_id: 'mine' }), tool('chat_post'), call('Write', { file_path: 'a.txt' })].map(at);
    };
    const change = limits.posts === 'ok' ? 'ask' : 'allow';
    const [command, file] = { anything: ['allow', 'allow'], asks: ['ask', 'allow'], files: ['deny', 'deny'] }[limits.own];
    expect(all({ by: undefined })).toEqual([command, command, 'allow', file, change, file, 'allow', file]);
    expect(all({ by: 'peer' })).toEqual(limits.theirs === 'never' ? Array(8).fill('deny') : ['deny', 'deny', 'allow', 'deny', change, 'deny', 'allow', 'deny']);

    // And the request itself, with the running turn.
    const f = setup({}, { chat: 'strict', request: 'strict', limits });
    const ask = by => f.turns.deliver(f.session, 'see @~/secret.txt', { v: 2, work_id: 'cw_1', chat_id: 'pr_1', by, level: 'strict', limits }, { seq: 7, causes: [MINE] });
    await ask('peer');
    expect([f.routePeer.mock.calls.length, f.work.refused.mock.calls.length]).toEqual(limits.theirs === 'never' ? [0, 1] : [1, 0]);
    await ask('me');
    expect(f.route.mock.calls[0][1]).toBe(limits.own === 'files' ? 'see ＠~/secret.txt' : 'see @~/secret.txt');
    f.begin(MINE); expect(await f.bash()).toBe(command);
    expect(await f.turns.limited(f.session)).toBe(limits.own === 'files'); void f.end();
    f.begin(PEER); expect([await f.bash(), await f.turns.limited(f.session)]).toEqual(['deny', true]);
  });

  it('that change while a turn runs count at once for less, and from the next one for more', async () => {
    const f = setup({}, { chat: 'strict', request: 'open', limits: OPEN, requestLimits: OPEN });
    f.begin(MINE); expect(await f.bash()).toBe('allow');
    f.level.limits = CAREFUL; expect(await f.bash()).toBe('ask');
    // Also for words that join it, and an answer to its question.
    f.begin(MINE); expect(await f.bash()).toBe('ask');
    f.session.waitingForAnswer = true; f.session.busy = false; void f.turns.turnEnded(f.session, {}); f.session.waitingForAnswer = false;
    f.level.limits = LEAST; f.begin(MINE); expect(await f.bash()).toBe('deny'); void f.end();
    f.level.limits = CAREFUL; f.begin(MINE); expect(await f.bash()).toBe('ask');
    f.level.limits = OPEN; expect(await f.bash()).toBe('ask');
    // Nor for what joins it.
    f.begin(MINE); expect(await f.bash()).toBe('ask'); void f.end();
    f.begin(MINE); expect(await f.bash()).toBe('allow'); void f.end();
    // The request brought less than the chat has now.
    f.level.requestLimits = CAREFUL;
    f.begin(MINE); expect(await f.bash()).toBe('ask');
  });

  it('end a running request of the other person at once', async () => {
    const f = setup({}, { chat: 'open', request: 'open', limits: OPEN, requestLimits: OPEN });
    const read = async () => (await f.turns.check(f.session, call('Read', { file_path: 'plan.txt' }))).decision;
    f.begin(PEER); expect(await read()).toBe('allow');
    f.level.limits = { ...OPEN, theirs: 'never' }; expect(await read()).toBe('deny');
    expect((await f.turns.check(f.session, tool('chat_post', { text: 'x' }))).decision).toBe('deny');
  });

  it('take back a Yes for good: a request the journal ended doesn\'t run, whatever is set later', async () => {
    const f = setup({}, { chat: 'open', request: 'open', by: 'peer', limits: OPEN, work: ['cw_1', 'cw_7'] });
    const read = async () => (await f.turns.check(f.session, call('Read', { file_path: 'plan.txt' }))).decision;
    const ask = work_id => f.turns.deliver(f.session, 'look', { v: 2, work_id, chat_id: 'pr_1', by: 'peer', level: 'open', limits: OPEN }, { seq: 7, causes: [] });
    await ask('cw_1'); expect(f.routePeer).toHaveBeenCalledTimes(1);
    f.begin(PEER); expect(await read()).toBe('allow');
    f.level.work = []; expect(await read()).toBe('deny');
    await ask('cw_1'); expect(f.routePeer).toHaveBeenCalledTimes(1);
    expect(f.work.refused).toHaveBeenCalledWith('convo-1', 7);
    // A journal from before that says nothing of it.
    delete f.level.work; expect(await read()).toBe('allow');
  });

  it('count for the documents as they are now, not as the turn began', async () => {
    const f = setup({}, { chat: 'open', request: 'open', limits: { ...OPEN, posts: 'ok' }, docState: 'mine_only' });
    const edit = async () => (await f.turns.check(f.session, tool('docs_edit', { doc_id: 'doc_1' }))).question;
    f.begin(MINE); expect(await edit()).toContain('It is in a post that Priya doesn\'t see yet.');
    f.level.docState = 'open'; expect(await edit()).toContain('Priya can see it.');
    // The documents alone are left, and this one was taken back.
    f.level.limits = { own: 'files', theirs: 'files', posts: 'itself' }; expect(await edit()).toContain('Priya can see it.');
    f.level.docState = 'ended';
    expect((await f.turns.check(f.session, tool('docs_edit', { doc_id: 'doc_1' }))).decision).toBe('deny');
    expect(await f.turns.tool(f.session, '/chat-post', { text: 'x', docs: ['doc_1'] })).toMatchObject({ status: 403, body: { error: expect.stringContaining('isn\'t shared in this chat') } });
  });

  it('need no other journal before each step: the other person\'s documents are asked for only when one isn\'t known', async () => {
    const f = setup({}, { chat: 'open', request: 'open', limits: { ...OPEN, own: 'files' }, light: true });
    const read = async id => (await f.turns.check(f.session, tool('docs_shared_read', { doc_id: id }))).decision;
    f.begin(MINE);
    await f.turns.refresh(f.session); f.level.asked.length = 0;
    await f.bash(); expect(await read('sh_1')).toBe('allow');
    expect(await f.turns.check(f.session, tool('docs_edit', { doc_id: 'doc_1' }))).toMatchObject({ decision: 'allow' });
    expect(f.level.asked).toEqual(Array(3).fill('/conversations/convo-1/chat?docs=own'));
    expect(await read('sh_9')).toBe('deny');
    expect(f.level.asked.at(-1)).toBe('/conversations/convo-1/chat');
  });

  it('stay for reading while the journal can\'t be reached, and nothing else runs', async () => {
    const f = setup({}, { chat: 'open', request: 'open', limits: OPEN, requestLimits: OPEN });
    const at = async what => (await f.turns.check(f.session, what)).decision;
    const all = async () => [await at(call('Read', { file_path: `${home}/secret.txt` })), await f.bash(), await at(tool('docs_create'))];
    f.begin(MINE); expect(await all()).toEqual(['allow', 'allow', 'allow']);
    f.level.down = true; expect(await all()).toEqual(['allow', 'deny', 'deny']);
    // Codex's own web search isn't stopped for that.
    expect(await f.turns.mayGoOn(f.session, { tool: 'other' })).toBe(true);
    f.level.down = false; expect(await all()).toEqual(['allow', 'allow', 'allow']);
    f.level.limits = CAREFUL; expect(await f.turns.mayGoOn(f.session, { tool: 'other' })).toBe(false); void f.end();
    f.level.down = true; f.begin(MINE); expect(await all()).toEqual(['deny', 'deny', 'deny']);
  });

  it('are asked for once more after a pause, so that a short restart of the journal stops nothing', async () => {
    const f = setup({}, { chat: 'open', request: 'open', limits: OPEN });
    f.begin(MINE); expect(await f.bash()).toBe('allow');
    f.level.down = true; f.level.asked.length = 0;
    f.level.pause = async () => { f.level.down = false; };
    expect(await f.bash()).toBe('allow');
    expect([f.level.asked.length, f.pause.mock.calls]).toEqual([2, [[2000]]]);
    // One that took its whole time to fail isn't waited for as well: the hook waits ten seconds.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      f.level.slow = 3000; f.level.down = true; f.pause.mockClear();
      expect(await f.turns.check(f.session, call('Bash', { command: 'ls' }))).toMatchObject({ decision: 'deny', offline: true });
      expect(f.pause).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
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
function setup(peopleChat = {}, level = { chat: 'open', request: 'open' }) {
  const save = vi.fn();
  const session = { peopleChat: { chatId: 'pr_1', peer: 'Priya', kind: 'claude', ...peopleChat } };
  const work = { note: () => true, refused: vi.fn(), finish: vi.fn(async () => {}), begun: vi.fn(), dropped: vi.fn(), requests: () => ('request' in level ? [{ id: 'cw_1', by: level.by, level: level.request, limits: level.requestLimits ?? level.limits }] : []) };
  const route = vi.fn(async () => true); const routePeer = vi.fn(async () => undefined);
  level.asked = [];
  const pause = vi.fn(async () => level.pause?.());
  const theirs = { id: 'cd_2', share_id: 'sh_1', yours: false, state: 'open', title: 'List' };
  const own = url => level.light && url.endsWith('?docs=own');
  const reply = url => ({ status: level.status ?? 200, data: { chat_id: level.chatId ?? 'pr_1', peer: 'Priya', level: level.chat, limits: level.limits, work: level.work, docs: [{ id: 'cd_1', doc_id: 'doc_1', yours: true, state: level.docState ?? 'open', title: 'Plan @~/secret.txt' }, ...(level.light && !own(url) ? [theirs] : [])], ...(own(url) ? { own_docs_only: true } : {}) } });
  const turns = createChatTurns({ work, request: async (_method, url) => { level.asked.push(url); if (level.slow) vi.setSystemTime(Date.now() + level.slow); if (level.down) throw new Error('down'); await level.wait; return reply(url); }, convoIdFor: () => 'convo-1', route, routePeer, save, home, pause, placeOf: () => ({ folder, received }) });
  const bash = async () => (await turns.check(session, call('Bash', { command: 'ls' }))).decision;
  // As the bridge does it: the turn begins, and ends.
  const begin = (...causes) => { turns.turnBegins(session, causes); session.busy = true; session.currentTurn ??= { causes: causes.flat() }; };
  const end = (how) => { session.busy = false; const done = turns.turnEnded(session, how); session.currentTurn = null; return done; };
  // The next process has what was saved, and no more.
  const restart = () => setup(JSON.parse(JSON.stringify(session.peopleChat)));
  return { session, turns, save, pause, bash, begin, end, restart, route, routePeer, level, work };
}

describe('the level of a turn', () => {
  it('is the journal\'s, asked again for every step; a running one never gets more', async () => {
    const f = setup();
    f.begin(MINE); expect(await f.bash()).toBe('allow');
    f.level.chat = 'strict'; expect(await f.bash()).toBe('deny');
    // Nor does what joins it.
    f.begin(MINE); expect(await f.bash()).toBe('deny'); void f.end();
    f.begin(MINE); expect(await f.bash()).toBe('deny');
    f.level.chat = 'open'; expect(await f.bash()).toBe('deny'); void f.end();
    // One that begins by itself has no words, and comes of the one before it.
    f.session.busy = true; expect(await f.bash()).toBe('deny'); void f.end();
    f.begin(MINE); expect(await f.bash()).toBe('allow'); void f.end();
    f.session.busy = true; expect(await f.bash()).toBe('allow');
    f.level.chat = 'careful'; void f.end(); f.begin(MINE); expect(await f.bash()).toBe('ask');
    // Nobody saw the end of that one.
    f.session.busy = false; f.session.currentTurn = null; f.level.chat = 'strict';
    f.begin(MINE); expect(await f.bash()).toBe('deny');
  });

  it('is the strictest one when the journal doesn\'t say, or says something else', async () => {
    for (const level of [{}, { chat: undefined }, { chat: 'full' }, { chat: null }, { chat: 'open', chatId: 'pr_2' }, { chat: 'open', status: 404 }, { chat: 'open', down: true }, { chat: 'open', request: undefined }, { chat: 'open', request: 'strict' }]) {
      const f = setup({ level: 'open' }, level);
      f.begin(MINE); expect(await f.bash(), JSON.stringify(level)).toBe('deny');
      expect(await f.turns.limited(f.session)).toBe(true);
    }
    // The journal was only away for a moment.
    const f = setup({}, { chat: 'open', down: true });
    f.begin(MINE); expect(await f.bash()).toBe('deny');
    f.level.down = false; expect(await f.bash()).toBe('allow');
  });

  it('isn\'t taken from an answer for an earlier turn', async () => {
    const f = setup(); let go;
    f.level.wait = new Promise(resolve => { go = resolve; });
    f.begin(MINE); const early = [f.bash(), f.bash()]; void f.end();
    f.begin(MINE); f.level.chat = 'strict'; go();
    expect(await Promise.all([...early, f.bash()])).toEqual(['deny', 'deny', 'deny']);
  });

  it('is nothing a call can bring along', async () => {
    const f = setup({}, { chat: 'strict' }); f.begin(MINE);
    for (const more of [{ level: 'open' }, { by: 'me', level: 'open', subAgent: true }]) expect((await f.turns.check(f.session, { ...call('Bash', { command: 'ls' }), ...more })).decision).toBe('deny');
  });

  it('keeps the other person\'s request from the agent at its strictest', async () => {
    for (const [level, request] of [[{ chat: 'strict' }, 'open'], [{ chat: 'open' }, 'strict'], [{ chat: 'open' }, undefined], [{ chat: 'open', down: true }, 'open']]) {
      const f = setup({}, level);
      await f.turns.deliver(f.session, 'look', { v: 2, work_id: 'cw_1', chat_id: 'pr_1', by: 'peer', level: request }, { seq: 7, causes: [] });
      expect(f.routePeer).not.toHaveBeenCalled();
      expect(f.work.refused).toHaveBeenCalledWith('convo-1', 7);
      // Its own person's words go on, and carry no file along.
      await f.turns.deliver(f.session, 'look at @~/secret.txt', { v: 2, work_id: 'cw_2', chat_id: 'pr_1', by: 'me', level: request }, { seq: 8, causes: [MINE] });
      expect(f.route.mock.calls[0][1]).toBe('look at \uff20~/secret.txt');
    }
  });
});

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
    // Cut off as well: what goes on may still be the other person's.
    const again = after.restart();
    again.begin(bridgeCause('restart')); expect(await again.bash()).toBe('deny'); void again.end({ waits: true });
    again.begin(bridgeCause('auto_resume')); expect(await again.bash()).toBe('deny'); void again.end();
    again.begin(bridgeCause('auto_resume')); expect(await again.bash()).toBe('allow');
  });

  it('come back when both turns hit the usage limit, and not for what the person types then', async () => {
    const f = setup(); f.begin(PEER); void f.end({ goesOn: true });
    f.begin(MINE); expect(await f.bash()).toBe('allow'); void f.end({ goesOn: true });
    // The limit resets: the bridge carries on, with nobody's name on it.
    f.begin(null); expect(await f.bash()).toBe('deny'); void f.end({ goesOn: true });
    f.begin(MINE); expect(await f.bash()).toBe('allow'); void f.end();
    f.begin(plainCause('reminder')); expect(await f.bash()).toBe('allow');
  });

  it('are over with the person\'s own turn when nothing takes the other one up again', async () => {
    const f = setup(); f.begin(PEER);
    const after = f.restart();
    after.begin(MINE); expect(await after.bash()).toBe('allow');
    expect(after.session.peopleChat).toMatchObject({ cut: true });
    void after.end();
    expect(after.session.peopleChat).not.toHaveProperty('cut');
    after.begin(plainCause('reminder')); expect(await after.bash()).toBe('allow');
  });

  it('stay when the turn that goes on is made of two', async () => {
    const f = setup(); f.begin(PEER); void f.end({ goesOn: true });
    // First the bridge has it compacted, then it goes on.
    f.begin(null); expect(await f.bash()).toBe('deny'); void f.end({ waits: true });
    f.begin(null); expect(await f.bash()).toBe('deny'); void f.end();
    f.begin(plainCause('reminder')); expect(await f.bash()).toBe('allow');
  });

  it('wait for what the bridge itself takes up, not for the rest of the queue', () => {
    for (const causes of [null, undefined, [], [bridgeCause('crash_recovery')], [cause('carry_on')], [MINE, bridgeCause('restart_note')]]) expect(takesUp(causes)).toBe(true);
    for (const causes of [[MINE], [PEER], [plainCause('reminder')], [plainCause('other')]]) expect(takesUp(causes)).toBe(false);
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
  const ask = by => f.turns.deliver(f.session, 'look at @~/secret.txt', { v: 2, work_id: 'cw_1', chat_id: 'pr_1', by, level: 'open' }, { seq: 7, causes: [MINE] });
  await ask('peer');
  expect(f.routePeer.mock.calls[0][1]).toBe('look at ＠~/secret.txt');
  // Their own words may name one.
  await ask('me');
  expect(f.route.mock.calls[0][1]).toBe('look at @~/secret.txt');
  expect(f.turns.withLine(f.session, [{ type: 'text', text: 'hi' }])[0].text).toContain('"Plan ＠~/secret.txt"');
});
