import { describe, expect, it, vi } from 'vitest';
import { claudeCall } from '../lib/people-chat-call-claude.js';
import { createChatGuard, decide, usedWords } from '../lib/people-chat-guard.js';

const HOME = '/home/sam';
const CHAT = `${HOME}/.matron-people-chats/pr_1`;
const own = [CHAT, `${HOME}/matron-files/pr_1/room`, `${HOME}/.claude/projects/-home-sam/session-1`];
const plan = { id: 'cd_1', doc_id: 'doc_1', share_id: 'sh_1', yours: true, state: 'open', title: 'Launch plan' };
const budget = { id: 'cd_2', doc_id: 'x', share_id: 'sh_2', yours: false, state: 'open', title: 'Budget' };
const notes = { id: 'cd_3', doc_id: 'doc_3', yours: true, state: 'mine_only', title: 'Notes' };
const docs = [plan, budget, notes];
const call = (name, input = {}, more = {}) => claudeCall({ tool_name: name, tool_input: input, cwd: CHAT, ...more });
const tool = (name, input) => call(`mcp__ask-user__${name}`, input);
const judge = (what, state = {}) => decide(what, { docs, peer: 'Priya', kind: 'claude', home: HOME, own, ...state });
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
    expect(judge(call('mcp__claude_ai_Gmail__search_threads'))).toEqual({ decision: 'ask', used: [{ kind: 'connector', name: 'Gmail' }] });
    expect(kinds(call('mcp__plugin_team_calendar__list'))).toEqual(['team calendar']);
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
    for (const command of ['cat ~/.cl*/x', 'ls ~/.*', 'cat "$HOME"/.codex/a', 'cd ~ && cat .claude/CLAUDE.md', 'cat ~/.{claude,codex}/a', 'python3 -c "print(open(\'/home/sam/.claude/x\').read())"', 'tar cf - -C ~ .matron-bridge-x']) {
      expect([command, kinds(call('Bash', { command }))]).toEqual([command, ['files']]);
    }
    for (const command of ['ls *.txt', 'ls ~/*', 'grep -r price ~/work', 'cat ~/.config/app.json', 'curl https://example.com/.claude/x']) expect([command, kinds(call('Bash', { command }))]).toEqual([command, []]);
    expect(kinds(call('Bash', { command: 'ls' }, { cwd: `${HOME}/.claude` }))).toEqual(['files']);
    expect(kinds(call('Grep', { pattern: 'price', path: HOME }))).toEqual(['files']);
    expect(kinds(call('Grep', { pattern: '/.claude/', path: `${HOME}/work` }))).toEqual([]);
    expect(kinds(call('Glob', { pattern: '~/.claude/**/*.md' }))).toEqual(['files']);
    expect(kinds(call('Glob', { pattern: '**/*.md', path: '/home' }))).toEqual(['files']);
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

  it('a connector, and a file sent to another chat', () => {
    expect(judge(call('mcp__gmail__send', { to: 'the client list' })).decision).toBe('ask');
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
    // One only its person can open; and one that isn't in the chat.
    expect(judge(tool('docs_edit', { doc_id: 'doc_3' }), { used }).decision).toBe('allow');
    expect(judge(tool('docs_edit', { doc_id: 'doc_9' }), { used }).decision).toBe('allow');
    // Unknown is taken as open.
    expect(judge(tool('docs_edit', { doc_id: 'doc_1' }), { used, docs: null }).question).toContain('Change the document? Priya can see it.');
    expect(judge(tool('docs_shared_edit', { doc_id: 'sh_9' }), { used }).question).toContain('Its owner can see it.');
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
  expect(usedWords([{ kind: 'chats' }, { kind: 'tracker' }, { kind: 'documents' }], 'Sam\'s')).toBe('Sam\'s other chats, Sam\'s tasks and Sam\'s other documents');
});

describe('the marks of a session', () => {
  function setup() {
    const session = { peopleChat: { chatId: 'pr_1', peer: 'Priya', kind: 'claude' }, _chatView: { docs } };
    const save = vi.fn();
    const docsOf = vi.fn(async () => { session._chatView = { docs }; return docs; });
    const guard = createChatGuard({ docsOf, save, ownFolders: () => own, home: HOME });
    return { session, save, docsOf, guard, check: (...args) => guard.check(session, tool(...args)) };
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
