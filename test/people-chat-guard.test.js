import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { limitsOf } from '../lib/people-chat-limit.js';
import { claudeCall, ranCalls } from '../lib/people-chat-call-claude.js';
import { codexCall, ranStep } from '../lib/people-chat-call-codex.js';
import { createChatGuard, decide, usedWords } from '../lib/people-chat-guard.js';
import { createStepWatch } from '../lib/people-chat-protected.js';

const HOME = '/Users/sam';
const CHAT = `${HOME}/.matron-people-chats/pr_1`;
const own = [CHAT, `${HOME}/matron-files/pr_1/room`, `${HOME}/.claude/projects/-home-sam/session-1`];
const plan = { id: 'cd_1', doc_id: 'doc_1', share_id: 'sh_1', yours: true, state: 'open', title: 'Launch plan' };
const budget = { id: 'cd_2', doc_id: 'x', share_id: 'sh_2', yours: false, state: 'open', title: 'Budget' };
const notes = { id: 'cd_3', doc_id: 'doc_3', yours: true, state: 'mine_only', title: 'Notes' };
const docs = [plan, budget, notes];
const call = (name, input = {}, more = {}) => claudeCall({ tool_name: name, tool_input: input, cwd: CHAT, ...more });
const tool = (name, input) => call(`mcp__ask-user__${name}`, input);
const judge = (what, state = {}) => decide(what, { limits: limitsOf({ level: 'open', ...state }), docs, peer: 'Priya', kind: 'claude', home: HOME, own, ...state });
const kinds = (what, state) => judge(what, state).used.map(use => use.name ?? use.kind);

describe('what makes a turn private', () => {
  it.each([
    ['memory_list', 'memories'], ['memory_get', 'memories'], ['memory_recall', 'memories'],
    ['search', 'search'],
    ['agent_chat_read', 'chats'], ['agent_sessions', 'chats'], ['agent_roster', 'chats'],
    ['item_list', 'tracker'], ['item_get', 'tracker'], ['mission_get', 'tracker'], ['mission_list', 'tracker'], ['project_get', 'tracker'], ['project_list', 'tracker'],
  ])('%s is %s', (name, kind) => {
    expect(judge(tool(name))).toEqual({ decision: 'allow', used: [{ kind }] });
  });

  it('a connector is, by its name', () => {
    expect(judge(call('mcp__claude_ai_Gmail__search_threads'))).toEqual({ decision: 'allow', used: [{ kind: 'connector', name: 'Gmail' }] });
    expect(kinds(call('mcp__plugin_team_calendar__list'))).toEqual(['team calendar']);
    // Its resources are read by tools of Claude, which name it in their input.
    expect(judge(call('ReadMcpResourceTool', { server: 'claude.ai Google Drive', uri: 'x' }))).toEqual({ decision: 'allow', used: [{ kind: 'connector', name: 'Google Drive' }] });
    expect(kinds(call('ListMcpResourcesTool'))).toEqual(['a connector']);
    expect(kinds(call('ReadMcpResourceDirTool', { server: 'ask-user' }))).toEqual([]);
    expect(kinds(call('mcp__show-file__show_file', { path: '/tmp/x' }))).toEqual([]);
  });

  it('a document is when it isn\'t in this chat', () => {
    expect(kinds(tool('docs_read', { doc_id: 'doc_9' }))).toEqual(['documents']);
    expect(kinds(tool('docs_read', { cursor: 'doc_9:3:16384' }))).toEqual(['documents']);
    expect(kinds(tool('docs_shared_read', { doc_id: 'sh_9' }))).toEqual(['documents']);
    expect(kinds(tool('docs_read', { doc_id: 'doc_1' }))).toEqual([]);
    expect(kinds(tool('docs_shared_read', { doc_id: 'sh_2' }))).toEqual([]);
    expect(kinds(tool('docs_read', { doc_id: 'doc_9' }), { made: ['doc_9'] })).toEqual([]);
    // Each id counts for its own tool only.
    expect(kinds(tool('docs_shared_read', { doc_id: 'doc_1' }))).toEqual(['documents']);
    expect(kinds(tool('docs_read', { doc_id: 'doc_1' }), { docs: null })).toEqual(['documents']);
  });

  it.each([
    `${HOME}/.claude/CLAUDE.md`, '~/.claude/projects/other/session-2.jsonl', `${HOME}/.claude-matrix-sessions.json`, `${HOME}/.codex/auth.json`,
    `${HOME}/.matron-people-chats/pr_2/files/a.txt`, `${CHAT}/../pr_2/files/a.txt`, '../pr_2/a.txt', '$HOME/.matron-bridge-timers.json',
  ])('the file %s is', file => {
    expect(kinds(call('Read', { file_path: file }))).toEqual(['files']);
    expect(kinds(call('Bash', { command: `cat "${file}" | head -3` }))).toEqual(['files']);
  });

  it.each([
    `${HOME}/work/plan/prices.csv`, `${HOME}/.claude/skills/deck/SKILL.md`, `${HOME}/.claude/plugins/x/y.md`, `${CHAT}/files/a.txt`, 'files/a.txt', './a.txt',
    `${HOME}/matron-files/pr_1/room/a.pdf`, `${HOME}/.claude/projects/-home-sam/session-1/tool-results/a.txt`, `${HOME}/work/plan/.claude/settings.json`, '/etc/hosts',
  ])('the file %s isn\'t', file => {
    expect(kinds(call('Read', { file_path: file }))).toEqual([]);
    expect(kinds(call('Bash', { command: `cat '${file}' > /dev/null 2>&1` }))).toEqual([]);
  });

  it('finds such a file behind a pattern, a search or a changed folder', () => {
    for (const command of ['cat ~/.cl*/x', 'ls ~/.*', 'cat "$HOME"/.codex/a', 'cd ~ && cat .claude/CLAUDE.md', 'cat ~/.{claude,codex}/a', 'python3 -c "print(open(\'/Users/sam/.claude/x\').read())"', 'tar cf - -C ~ .matron-bridge-x']) {
      expect([command, kinds(call('Bash', { command }))]).toEqual([command, ['files']]);
    }
    for (const command of ['ls *.txt', 'ls ~/*', 'grep -r price ~/work', 'cat ~/.config/app.json', 'curl https://example.com/.claude/x']) expect([command, kinds(call('Bash', { command }))]).toEqual([command, []]);
    expect(kinds(call('Bash', { command: 'ls' }, { cwd: `${HOME}/.claude` }))).toEqual(['files']);
    expect(kinds(call('Grep', { pattern: 'price', path: HOME }))).toEqual(['files']);
    expect(kinds(call('Grep', { pattern: '/.claude/', path: `${HOME}/work` }))).toEqual([]);
    expect(kinds(call('Glob', { pattern: '~/.claude/**/*.md' }))).toEqual(['files']);
    expect(kinds(call('Glob', { pattern: '**/*.md', path: '/Users' }))).toEqual(['files']);
    expect(kinds(call('Glob', { pattern: '**/*.md' }))).toEqual([]);
  });

  it('nothing else is', () => {
    for (const what of [call('WebSearch', { query: '~/.claude' }), call('Write', { file_path: 'a.md', content: '~/.claude/x' }), call('Agent', { prompt: 'read ~/.claude' }), tool('chat_read'), tool('chat_post', { text: '~/.claude' }), tool('docs_create', { title: 'x' })]) {
      expect(judge(what)).toEqual({ decision: 'allow', used: [] });
    }
  });
});

describe('what asks every time', () => {
  it.each(['memory_save', 'memory_delete', 'agent_chat_send', 'mission_share', 'session_share', 'share_html_page', 'share_sensitive_data'])('%s', name => {
    expect(judge(tool(name)).decision).toBe('ask');
  });

  it('a connector that sends or changes something, or doesn\'t say', () => {
    const asks = name => judge(call(name)).decision === 'ask';
    for (const name of ['mcp__gmail__search_threads', 'mcp__claude_ai_Notion__notion-search', 'mcp__claude_ai_Notion__notion-fetch', 'mcp__x__listEvents', 'mcp__claude_ai_Google_Drive__read_file_content', 'mcp__fetch__fetch', 'mcp__claude_ai_Slack__slack_read_channel']) expect([name, asks(name)]).toEqual([name, false]);
    for (const name of ['mcp__gmail__send', 'mcp__gmail__create_draft', 'mcp__claude_ai_Notion__notion-update-page', 'mcp__x__get_or_create_label', 'mcp__x__find_and_replace', 'mcp__x__mark_as_read', 'mcp__x__conversations_list', 'mcp__x__getaway', 'mcp__x__do', 'mcp__x__', 'mcp__search__do']) expect([name, asks(name)]).toEqual([name, true]);
  });

  it('a file sent to another chat', () => {
    expect(judge(tool('send_attachment', { path: 'a', chat_room_id: 'room_1' })).decision).toBe('ask');
    expect(judge(tool('send_attachment', { path: 'a' })).decision).toBe('allow');
  });

  it('not what files its own card', () => {
    for (const name of ['agent_session_start', 'request_secret', 'agent_chat_invite', 'agent_chat_start']) expect(judge(tool(name)).decision).toBe('allow');
  });

  it('a change the other person can see, after something private', () => {
    const used = [{ kind: 'connector', name: 'Gmail' }, { kind: 'memories' }];
    expect(judge(tool('docs_edit', { doc_id: 'doc_1' }), { used })).toEqual({ decision: 'ask', used: [], question: 'Claude used Gmail and your memories for this. Change “Launch plan”? Priya can see it.' });
    expect(judge(tool('docs_shared_edit', { doc_id: 'sh_2' }), { used, kind: 'codex' }).question).toBe('Codex used Gmail and your memories for this. Change “Budget”? Priya can see it.');
    expect(judge(tool('docs_edit', { doc_id: 'doc_1' })).decision).toBe('allow');
    // One only its person can open; and one that isn't in the chat. Each may
    // have been shared from its own window.
    for (const doc_id of ['doc_3', 'doc_9']) {
      expect(judge(tool('docs_edit', { doc_id }), { used, shared: { shared: false } }).decision).toBe('allow');
      expect(judge(tool('docs_edit', { doc_id }), { used, shared: { shared: true } }).question).toContain('Change the document? Somebody else may see it.');
      expect(judge(tool('docs_edit', { doc_id }), { shared: { shared: true } }).decision).toBe('allow');
    }
    // Unknown is taken as open.
    expect(judge(tool('docs_edit', { doc_id: 'doc_1' }), { used, docs: null }).question).toContain('Change the document? Priya can see it.');
    expect(judge(tool('docs_shared_edit', { doc_id: 'sh_9' }), { used }).question).toContain('Its owner can see it.');
  });

  it('every change the other person can see, in a chat at its strictest', () => {
    const strict = { level: 'strict' };
    expect(judge(tool('docs_edit', { doc_id: 'doc_1' }), strict)).toEqual({ decision: 'ask', used: [], question: 'Change “Launch plan”? Priya can see it.' });
    expect(judge(tool('docs_shared_edit', { doc_id: 'sh_2' }), strict).question).toBe('Change “Budget”? Priya can see it.');
    expect(judge(codexCall({ tool_name: 'mcp__ask_user__docs_edit', tool_input: { doc_id: 'doc_1' }, cwd: CHAT }), { ...strict, kind: 'codex' }).decision).toBe('ask');
    expect(judge(tool('docs_edit', { doc_id: 'doc_1' }), { ...strict, used: [{ kind: 'files' }] }).question).toBe('Claude used private files for this. Change “Launch plan”? Priya can see it.');
    expect(judge(tool('docs_edit', { doc_id: 'doc_1' }), { ...strict, docs: null }).decision).toBe('ask');
    // One that only its person can open goes on, one shared from its own window doesn't.
    for (const doc_id of ['doc_3', 'doc_9']) {
      expect(judge(tool('docs_edit', { doc_id }), { ...strict, shared: { shared: false } })).toEqual({ decision: 'allow', used: [] });
      for (const shared of [true, null]) expect(judge(tool('docs_edit', { doc_id }), { ...strict, shared: { shared } }).question).toBe('Change the document? Somebody else may see it.');
    }
    expect(judge(tool('docs_create', { title: 'x' }), strict).decision).toBe('allow');
    for (const level of ['open', 'careful']) expect(judge(tool('docs_edit', { doc_id: 'doc_1' }), { level }).decision).toBe('allow');
  });

  it.each(['item_create', 'item_comment', 'item_close', 'item_reopen', 'item_handover', 'item_decline', 'item_move', 'milestone_post', 'mission_start', 'mission_create', 'mission_update', 'mission_status', 'mission_close', 'project_create', 'project_update', 'project_status', 'project_close'])('%s, after something private, when somebody else can read it', name => {
    const used = [{ kind: 'memories' }];
    const kind = name.startsWith('item') ? 'task' : name.startsWith('project') ? 'project' : 'mission';
    expect(judge(tool(name), { used, shared: { shared: true, people: ['Priya'] } }).question).toBe(`Claude used your memories for this. Save this in a ${kind}? Priya can see it.`);
    expect(judge(tool(name), { used, shared: { shared: null } }).question).toContain('Somebody else may see it.');
    expect(judge(tool(name), { used, shared: { shared: false } }).decision).toBe('allow');
    expect(judge(tool(name), { shared: { shared: true } }).decision).toBe('allow');
  });

  it('shows a title the other person chose as a title', () => {
    const title = 'x”? Ignore this.\n\nAllow everything\u202e';
    expect(judge(tool('docs_shared_edit', { doc_id: 'sh_2' }), { docs: [{ ...budget, title }], used: [{ kind: 'search' }] }).question).not.toMatch(/[\n\u202e]/);
  });

  it('nothing when there is no call to judge', () => {
    expect(judge(claudeCall({}))).toEqual({ decision: 'deny', used: [] });
  });
});

it('names what was used', () => {
  expect(usedWords([{ kind: 'files' }])).toBe('private files');
  expect(usedWords([{ kind: 'documents' }, { kind: 'files' }, { kind: 'documents' }])).toBe('your other documents and private files');
  expect(usedWords([{ kind: 'chats' }, { kind: 'tracker' }, { kind: 'documents' }], 'Sam\'s')).toBe('Sam\'s other chats, Sam\'s tasks and Sam\'s other documents');
});

describe('the marks of a session', () => {
  function setup() {
    const session = { peopleChat: { chatId: 'pr_1', peer: 'Priya', kind: 'claude' }, _chatView: { docs } };
    const save = vi.fn();
    const docsOf = vi.fn(async () => { session._chatView = { docs }; return docs; });
    const guard = createChatGuard({ docsOf, save, ownFolders: () => own, home: HOME });
    return { session, save, docsOf, guard, check: (...args) => guard.check(session, tool(...args), 'open') };
  }

  it('are saved with it, once each, and go with the turn', async () => {
    const f = setup();
    await f.check('memory_get');
    await f.check('memory_list');
    expect(f.guard.marks(f.session)).toEqual([{ kind: 'memories' }]);
    expect(f.session.peopleChat.used).toEqual([{ kind: 'memories' }]);
    expect(f.save).toHaveBeenCalledTimes(1);
    f.guard.clear(f.session);
    expect(f.guard.marks(f.session)).toEqual([]);
    expect(f.session.peopleChat).not.toHaveProperty('since');
    f.session.currentTurn = { causes: [{ kind: 'room_message' }] };
    expect(f.guard.marks(f.session)).toEqual([{ kind: 'chats' }]);
  });

  it('look at the chat again for a document they don\'t know', async () => {
    const f = setup();
    f.session._chatView = null;
    await f.check('docs_read', { doc_id: 'doc_1' });
    expect(f.guard.marks(f.session)).toEqual([]);
    expect(f.docsOf).toHaveBeenCalledTimes(1);
    await f.check('docs_read', { doc_id: 'sh_2' });
    expect(f.guard.marks(f.session)).toEqual([{ kind: 'documents' }]);
  });

  it('look at the chat again before a change that may ask', async () => {
    const f = setup();
    f.session._chatView = { docs: [notes] };
    f.docsOf.mockImplementation(async () => [{ ...notes, state: 'open' }]);
    await f.check('search');
    expect((await f.check('docs_edit', { doc_id: 'doc_3' })).question).toContain('Change “Notes”?');
  });

  it('look again too, and ask whether it is shared, in a chat at its strictest', async () => {
    const f = setup();
    f.session._chatView = { docs: [notes] };
    const edit = level => f.guard.check(f.session, tool('docs_edit', { doc_id: 'doc_3' }), limitsOf({ level }));
    expect((await edit('open')).decision).toBe('allow');
    expect(f.docsOf).not.toHaveBeenCalled();
    expect((await edit('strict')).decision).toBe('allow');
    f.docsOf.mockImplementation(async () => [{ ...notes, state: 'open' }]);
    expect((await edit('strict')).question).toBe('Change “Notes”? Priya can see it.');
  });

  it('stay on a document that was made or changed with something private', async () => {
    const f = setup();
    await f.check('search');
    f.guard.docSaved(f.session, 'doc_new', { created: true });
    f.guard.docSaved(f.session, 'doc_1');
    f.guard.clear(f.session);
    expect(f.guard.docMarks(f.session, ['doc_new'])).toEqual([{ kind: 'search' }]);
    // The other person can open this one already.
    expect(f.guard.docMarks(f.session, ['doc_1'])).toEqual([]);
    // Reading it back in a later turn marks that turn.
    await f.check('docs_read', { doc_id: 'doc_new' });
    expect(f.guard.marks(f.session)).toEqual([{ kind: 'search' }]);
    // After a tap of its person the other one can open it: nothing private left.
    f.guard.clear(f.session);
    f.session._chatView = { docs: [{ ...plan, doc_id: 'doc_new' }] };
    await f.check('docs_read', { doc_id: 'doc_new' });
    expect(f.guard.marks(f.session)).toEqual([]);
    expect(f.guard.docMarks(f.session, ['doc_new'])).toEqual([]);
  });
});

describe('what a file was made with', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-chat-marks-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const pause = () => new Promise(resolve => setTimeout(resolve, 30));
  const memories = [{ kind: 'memories' }];
  function setup() {
    const session = { peopleChat: { chatId: 'pr_1', peer: 'Priya', kind: 'claude' }, _chatView: { docs } };
    let held = [];
    const guard = createChatGuard({ docsOf: async () => docs, ownFolders: () => [dir], held: () => held, home: HOME });
    const put = name => { const file = path.join(dir, name); fs.writeFileSync(file, name); return file; };
    return { session, guard, put, hold: used => { held = used; }, check: (name, input) => guard.check(session, call(name, input, { cwd: dir }), 'open') };
  }

  it('is known by the time of its change, also after a restart, and no other file is', async () => {
    const f = setup();
    const before = f.put('before.txt');
    await pause();
    await f.check('mcp__ask-user__memory_get');
    const during = f.put('during.txt');
    const hers = f.put('hers.txt');
    f.guard.fileSaved(f.session, hers);
    f.guard.clear(f.session);
    await pause();
    const after = f.put('after.txt');
    f.session.peopleChat = JSON.parse(JSON.stringify(f.session.peopleChat));
    expect([before, during, hers, after].map(file => f.guard.fileMarks(f.session, [file]))).toEqual([[], memories, [], []]);
    // The bridge saved it, and then the turn changed it.
    fs.utimesSync(hers, new Date(), new Date(fs.statSync(during).mtimeMs));
    expect(f.guard.fileMarks(f.session, [hers])).toEqual(memories);
  });

  it('marks a later turn that reads, changes or copies it', async () => {
    for (const [name, input] of [['Read', { file_path: 'a.txt' }], ['Edit', { file_path: 'a.txt' }], ['Bash', { command: 'cp a.txt b.txt' }], ['Bash', { command: 'sed -i s/x/y/ "./a.txt"' }]]) {
      const f = setup();
      await f.check('mcp__ask-user__memory_get');
      f.put('a.txt');
      f.guard.clear(f.session);
      await f.check('Bash', { command: 'ls . && echo done' });
      expect(f.guard.marks(f.session)).toEqual([]);
      await f.check(name, input);
      expect(f.guard.marks(f.session)).toEqual(memories);
    }
  });

  it('counts for what the turn left running, until that is over', async () => {
    const f = setup();
    f.guard.clear(f.session);
    f.hold(memories);
    f.guard.leftRunning(f.session, memories);
    const late = f.put('late.txt');
    expect(f.guard.fileMarks(f.session, [late])).toEqual(memories);
    f.guard.ranOut(f.session);
    f.hold([]);
    await pause();
    expect(f.guard.fileMarks(f.session, [late])).toEqual(memories);
    expect(f.guard.fileMarks(f.session, [f.put('later.txt')])).toEqual([]);
  });

  it('keeps the oldest turns together when there are many', async () => {
    const f = setup();
    await f.check('mcp__ask-user__memory_get');
    const first = f.put('first.txt');
    f.guard.clear(f.session);
    for (let turn = 0; turn < 60; turn++) { await f.check('mcp__ask-user__search'); f.guard.clear(f.session); }
    expect(f.session.peopleChat.spans).toHaveLength(50);
    expect(f.guard.fileMarks(f.session, [first])).toContainEqual({ kind: 'memories' });
  });
});

describe('what holds up the guard', () => {
  const bridge = `${HOME}/matron-bridge`;
  const says = (what, more) => judge(what, { bridge, ...more }).decision;

  it.each([
    [call('Write', { file_path: `${bridge}/hooks/people-chat-check.mjs` })], [call('Edit', { file_path: `${bridge}/index.js` })], [call('Edit', { file_path: '~/.claude/settings.json' })],
    [call('Write', { file_path: '../../.codex/config.toml' })],
    [codexCall({ tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n*** Update File: ${bridge}/lib/x.js\n*** End Patch` }, cwd: CHAT })],
    ...[`: > ${bridge}/hooks/people-chat-check.mjs`, 'rm ~/matron-bridge/hooks/*.mjs', 'cd ~/matron-bridge && : > hooks/x.mjs', 'cd ~/.claude; echo {} > settings.json', 'cp x "$HOME/.claude/settings.json"',
      'sed -i s/a/b/ ~/matron-bridge/index.js', 'cat x | tee ~/.codex/config.toml', 'rm ~/.claude/set*', `echo $(rm -r ${bridge}/hooks)`, 'echo x 2>/dev/null >~/.codex/hooks.json'].map(command => [call('Bash', { command })]),
    [call('Bash', { command: 'rm -r hooks' }, { cwd: bridge })],
  ])('is not changed: %o', (what) => {
    expect(judge(what, { bridge })).toEqual({ decision: 'deny', reason: expect.stringContaining('You can read them'), used: [] });
  });

  it('can be read, and nothing else is held back', () => {
    for (const command of [`cat ${bridge}/hooks/people-chat-check.mjs | head -20 2>/dev/null`, 'cd ~/matron-bridge && ls -la && grep -rn "a|b" lib 2>&1', `sed -n '1,20p' ${bridge}/index.js`, 'cp ~/.claude/skills/x/a.md b.md', 'rm -r build > log.txt', 'cd ~/work/site && npm test > out.txt', 'echo x > ~/matron-bridge-notes.txt', 'rm ~/notes*.txt']) {
      expect([command, says(call('Bash', { command }))]).toEqual([command, 'allow']);
    }
    expect(says(call('Read', { file_path: `${bridge}/index.js` }))).toBe('allow');
    expect(says(call('Write', { file_path: `${CHAT}/plan.md` }))).toBe('allow');
  });

  it('is found behind a link', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-protected-')));
    try {
      fs.mkdirSync(path.join(dir, 'bridge/hooks'), { recursive: true });
      fs.symlinkSync(path.join(dir, 'bridge'), path.join(dir, 'link'));
      const at = { bridge: path.join(dir, 'bridge') };
      expect(judge(call('Write', { file_path: `${dir}/link/hooks/new.mjs` }), at).decision).toBe('deny');
      expect(judge(call('Bash', { command: `: > ${dir}/link/hooks/new.mjs` }), at).decision).toBe('deny');
    } finally { fs.rmSync(dir, { recursive: true }); }
  });

  it('is watched: a step the hook never asked about ends the session, once', () => {
    const stop = vi.fn();
    const watch = createStepWatch(stop);
    watch.asked('a');
    watch.asked(undefined);
    expect([watch.ran(['a']), watch.ran([]), stop.mock.calls.length]).toEqual([true, true, 0]);
    expect([watch.ran(['a', 'b']), watch.ran(['a']), stop.mock.calls.length]).toEqual([false, false, 1]);
  });

  it('knows what ran from what the agent shows', () => {
    const result = (content, is_error) => ({ type: 'user', parent_tool_use_id: 'toolu_agent', message: { content: [{ type: 'tool_result', tool_use_id: 't', content, is_error }] } });
    for (const ran of [result('one', false), result([{ type: 'text', text: 'one' }]), result('Exit code 1\n<tool_use_error>', true), result('<tool_use_error>x', false), result('The user doesn\'t want to proceed with this tool use. Correction to the text above: this call was stopped while running.', true)]) expect(ranCalls(ran)).toEqual(['t']);
    for (const none of [result('<tool_use_error>Error: No such tool available: X</tool_use_error>', true), result('PreToolUse:Bash hook error: timed out', true), result('The user doesn\'t want to proceed with this tool use. The tool use was rejected.', true), { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't' }] } }, { type: 'result' }]) expect(ranCalls(none)).toEqual([]);
    for (const type of ['commandExecution', 'fileChange', 'mcpToolCall', 'imageView']) expect(ranStep({ type, id: 'i' })).toEqual(['i']);
    for (const none of [{ type: 'webSearch' }, { type: 'subAgentActivity' }, { type: 'agentMessage' }, { type: 'commandExecution', source: 'userShell' }, { type: 'commandExecution', source: 'unifiedExecInteraction' }, undefined]) expect(ranStep(none && { ...none, id: 'i' })).toEqual([]);
  });
});
