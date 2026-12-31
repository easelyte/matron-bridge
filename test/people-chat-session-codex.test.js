import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { CodexAppServerSession, TurnRefusedError } from '../lib/codex-app-session.js';
import { wireCodexAppSession } from '../lib/codex-app-wiring.js';
import { codexCall, patchPaths, toolName } from '../lib/people-chat-call-codex.js';
import { decide } from '../lib/people-chat-guard.js';
import { peopleChatSessionKind } from '../lib/people-chat-session.js';
import { hasPersonsYes, watchBackground } from '../lib/people-chat-session-codex.js';

const HOME = '/Users/sam';
const CHAT = `${HOME}/.matron-people-chats/pr_1`;
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

describe('which agent these sessions run', () => {
  const kind = env => peopleChatSessionKind({ MATRON_PEOPLE_CHAT_SESSION: '1', ...env });
  it('is Codex only with its app server', () => {
    expect(kind({ MATRON_PEOPLE_CHAT_AGENT: '1', MATRON_CODEX_TRANSPORT: 'exec' })).toBe('claude');
    expect(kind({ MATRON_PEOPLE_CHAT_AGENT: 'codex' })).toBe(process.platform === 'win32' ? null : 'codex');
    expect(kind({ MATRON_PEOPLE_CHAT_AGENT: 'codex', MATRON_CODEX_TRANSPORT: 'exec' })).toBe(null);
    expect(kind({ MATRON_PEOPLE_CHAT_AGENT: 'codex', MATRON_PEOPLE_CHAT_SESSION: '0' })).toBe(null);
  });
});

describe('a call of Codex, as the guard reads it', () => {
  const call = (tool_name, tool_input = {}) => codexCall({ tool_name, tool_input, cwd: CHAT });
  const judge = what => decide(what, { docs: [], peer: 'Priya', kind: 'codex', home: HOME, own: [CHAT] });
  const kinds = what => judge(what).used.map(use => use.name ?? use.kind);

  it('knows commands, patches and pictures by the files they name', () => {
    expect(kinds(call('Bash', { command: 'cat notes.txt' }))).toEqual([]);
    expect(kinds(call('Bash', { command: 'cat ~/.codex/sessions/2026/x.jsonl' }))).toEqual(['files']);
    expect(kinds(codexCall({ tool_name: 'Bash', tool_input: { command: 'cat x.jsonl' }, cwd: `${HOME}/.codex/sessions` }))).toEqual(['files']);
    expect(kinds(call('view_image', { path: `${HOME}/.matron/shot.png` }))).toEqual(['files']);
    expect(kinds(call('Bash', { command: 'cat ~/.codex/skills/own/SKILL.md' }))).toEqual([]);
    const patch = '*** Begin Patch\n*** Add File: a b.txt\n+*** no file\n*** Update File: old.txt\n*** Move to: sub/new.txt\n@@\n-x\n+y\n*** Delete File: /tmp/z\n*** End Patch';
    expect(patchPaths(patch)).toEqual(['a b.txt', 'old.txt', 'sub/new.txt', '/tmp/z']);
    expect(kinds(call('apply_patch', { command: patch }))).toEqual([]);
    expect(kinds(call('apply_patch', { command: '*** Begin Patch\n*** Update File: ../../.claude/CLAUDE.md\n*** End Patch' }))).toEqual(['files']);
    expect(call('update_plan', { plan: [] })).toEqual({ tool: 'other', cwd: CHAT });
    expect([codexCall({}), codexCall({ tool_name: 7 })]).toEqual([null, null]);
  });

  it('knows the bridge\'s own tools and connectors, however Codex writes the server', () => {
    expect(toolName('mcp__ask_user__docs_edit')).toBe('mcp__ask-user__docs_edit');
    expect(judge(call('mcp__ask_user__memory_get'))).toEqual({ decision: 'allow', used: [{ kind: 'memories' }] });
    expect(judge(call('mcp__ask_user__memory_save')).decision).toBe('ask');
    expect(call('mcp__ask_user__docs_read', { cursor: 'doc_9:3:1' })).toMatchObject({ tool: 'docs_read', doc: 'doc_9' });
    expect(call('mcp__ask_user__item_comment', { id: 7, body: 'x' })).toEqual({ tool: 'item_comment', item: 7 });
    expect(judge(call('mcp__show_file__show_file', { path: '/tmp/x' }))).toEqual({ decision: 'allow', used: [] });
    expect(judge(call('mcp__my_mail__send_mail'))).toEqual({ decision: 'ask', used: [{ kind: 'connector', name: 'my mail' }] });
    // The apps of the person's account.
    expect(judge(call('mcp__codex_apps__gmail_send_email'))).toEqual({ decision: 'ask', used: [{ kind: 'connector', name: 'gmail' }] });
    // Reading follows the rules of any chat, but is a private use.
    expect(judge(call('mcp__codex_apps__gmail_search_emails'))).toEqual({ decision: 'allow', used: [{ kind: 'connector', name: 'gmail' }] });
    expect(judge(call('read_mcp_resource', { server: 'my-mail', uri: 'x' }))).toEqual({ decision: 'allow', used: [{ kind: 'connector', name: 'my mail' }] });
    expect(judge(call('list_mcp_resources'))).toEqual({ decision: 'allow', used: [{ kind: 'connector', name: 'a connector' }] });
    expect(kinds(call('list_mcp_resources', { server: 'ask-user' }))).toEqual([]);
  });

  it('takes the yes to the guard\'s card for the question Codex asks after it', () => {
    const ask = (serverName, _meta) => hasPersonsYes({ method: 'mcpServer/elicitation/request', params: { serverName, _meta } });
    expect(ask('my-mail', { codex_approval_kind: 'mcp_tool_call', tool_name: 'send_mail', tool_params: {} })).toBe(true);
    // The guard let this one go without a card.
    expect(ask('my-mail', { codex_approval_kind: 'mcp_tool_call', tool_name: 'list_mail', tool_params: {} })).toBe(false);
    // A form of the connector itself, or a server of the bridge, had no card.
    expect(ask('my-mail', { tool_name: 'send_mail' })).toBe(false);
    expect(ask('ask-user', { codex_approval_kind: 'mcp_tool_call', tool_name: 'memory_list', tool_params: {} })).toBe(false);
    expect(hasPersonsYes({ method: 'item/commandExecution/requestApproval', params: {} })).toBe(false);
  });
});

class FakeClient extends EventEmitter {
  constructor() {
    super();
    this.child = { pid: 1 };
    this.initResult = {};
    this.calls = [];
    this.connect = async () => this.initResult;
    this.close = () => { this.closed = true; };
    this.request = async (method, params) => {
      this.calls.push([method, params]);
      if (method === 'config/read') return { config: { model: 'm', model_reasoning_effort: 'low' } };
      if (method.startsWith('thread/')) return { thread: { id: params.threadId ?? 'thread-1', status: { type: 'idle' } } };
      return method === 'turn/start' ? { turn: { id: `turn-${this.calls.length}` } } : {};
    };
  }
}
function setup(profile) {
  const clients = [];
  const commands = [];
  const codex = new CodexAppServerSession({ cwd: '/w', sandbox: 'danger-full-access', approvalPolicy: 'on-request', config: { mcp_servers: {} }, profile,
    clientFactory: ({ command }) => { commands.push(command); clients.push(new FakeClient()); return clients.at(-1); } });
  const refused = [];
  const exits = [];
  codex.on('turn-refused', reason => refused.push(reason));
  codex.on('turn-exit', exit => exits.push(exit));
  const methods = () => clients.flatMap(client => client.calls.map(([method]) => method));
  const send = async () => { const sent = codex.send([{ type: 'text', text: 'hi' }]); await settle(); return sent; };
  const complete = () => clients.at(-1).emit('notification', { method: 'turn/completed', params: { threadId: codex.threadId, turn: { id: codex.turnId, status: 'completed' } } });
  return { codex, clients, commands, refused, exits, methods, send, complete };
}

describe('a Codex session with a profile', () => {
  it('builds its thread with it, asks before every turn, and builds again when it changed', async () => {
    let skills = ['a'];
    const verify = vi.fn(async () => null);
    const h = setup({ command: () => '/checked/codex', config: async () => ({ project_doc_max_bytes: 0, skills }), verify });
    await h.send();
    const [, params] = h.clients[0].calls.find(([method]) => method === 'thread/start');
    expect(params).toMatchObject({ sandbox: 'danger-full-access', approvalPolicy: 'on-request', config: { project_doc_max_bytes: 0, skills: ['a'], mcp_servers: {} } });
    expect(h.commands).toEqual(['/checked/codex']);
    h.complete();
    await h.send();
    h.complete();
    expect(verify).toHaveBeenCalledTimes(2);
    expect(h.clients).toHaveLength(1);
    skills = ['a', 'b'];
    await h.send();
    expect(h.clients).toHaveLength(2);
    expect(h.clients[1].calls.find(([method]) => method === 'thread/resume')[1]).toMatchObject({ threadId: 'thread-1', config: { skills: ['a', 'b'] } });
  });

  it.each([
    ['the check says no', { config: async () => ({}), verify: async () => 'the hook is off' }, 'the hook is off'],
    ['the check breaks', { config: async () => ({}), verify: async () => { throw new Error('gone'); } }, 'the gate could not be checked (gone)'],
    ['there can be no thread', { config: async () => { throw new TurnRefusedError('another Codex'); }, verify: async () => null }, 'another Codex'],
  ])('starts no turn when %s', async (_name, profile, reason) => {
    const h = setup(profile);
    expect(await h.send()).toBe(true);
    expect(h.refused).toEqual([reason]);
    expect(h.exits).toHaveLength(1);
    expect(h.methods()).not.toContain('turn/start');
    expect(h.codex.busy).toBe(false);
  });
});

describe('a thread another Codex still has', () => {
  it('is waited for after a restart, and only by a session that says so', async () => {
    const taken = (h, times) => h.codex.on('spawn', () => {
      const { request } = h.clients[0];
      h.clients[0].request = async (method, params) => {
        if (method === 'thread/start' && times-- > 0) throw new Error('thread x already has an active writer');
        return request(method, params);
      };
    });
    const start = async (profile, times) => {
      const h = setup(profile);
      h.codex.connection();
      taken(h, times);
      await h.send();
      return h;
    };
    const waits = await start({ config: async () => ({}), writerWaits: 2 }, 2);
    await vi.waitFor(() => expect(waits.methods()).toContain('turn/start'), 3000);
    const longer = await start({ config: async () => ({}), writerWaits: 1 }, 2);
    await vi.waitFor(() => expect(longer.exits[0]?.stderr).toContain('active writer'), 3000);
    const ordinary = await start(null, 1);
    expect(ordinary.exits[0].stderr).toContain('active writer');
  });
});

describe('what a Codex session left running', () => {
  it('is its commands and its sub-agents, until they end or the connection does', () => {
    const codex = Object.assign(new EventEmitter(), { alive: true, threadId: 'own', client: new EventEmitter() });
    const typed = vi.fn();
    const running = watchBackground(codex, typed);
    codex.emit('server-spawn');
    const say = (method, params) => { codex.client.emit('notification', { method, params }); return running(); };
    const item = { type: 'commandExecution', id: 'c1' };
    expect(say('item/started', { threadId: 'own', item })).toBe(true);
    expect(say('turn/completed', { threadId: 'own', turn: {} })).toBe(true);
    expect(say('item/completed', { threadId: 'own', item })).toBe(false);
    expect(say('thread/status/changed', { threadId: 'own', status: { type: 'active' } })).toBe(false);
    expect(say('thread/status/changed', { threadId: 'other', status: { type: 'active' } })).toBe(true);
    expect(say('item/started', { threadId: 'other', item })).toBe(true);
    expect(say('turn/completed', { threadId: 'other', turn: {} })).toBe(true);
    expect(say('item/completed', { threadId: 'other', item })).toBe(false);
    say('item/commandExecution/terminalInteraction', { threadId: 'own', stdin: 'cat x\n' });
    expect(typed).toHaveBeenCalledExactlyOnceWith('cat x\n');
    say('item/started', { threadId: 'own', item });
    codex.emit('connection-reset');
    expect(running()).toBe(false);
    say('item/started', { threadId: 'own', item });
    codex.alive = false;
    expect(running()).toBe(false);
  });
});

describe('a connector\'s call Codex asks about', () => {
  function wired(options) {
    const codex = Object.assign(new EventEmitter(), { threadId: 'own', childThreads: new Set(), client: { respond: vi.fn(() => true), rejectRequest: vi.fn() } });
    const session = { codex, alive: true, busy: true };
    const publishPrompt = vi.fn(() => true);
    wireCodexAppSession(session, { publisher: {}, convoIdFor: () => 'c', stream: vi.fn(), activity: vi.fn(), status: vi.fn(), notice: vi.fn(), publishText: vi.fn(), publishPrompt, ...options });
    const ask = (tool, threadId = 'own') => codex.emit('request', { id: 1, method: 'mcpServer/elicitation/request', params: { threadId, serverName: 'my-mail', mode: 'form', message: 'Allow it?',
      requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: tool, tool_params: { to: 'bob' } } } });
    return { codex, session, publishPrompt, ask };
  }

  it('needs no second yes, also from a sub-agent', () => {
    const h = wired({ saidYes: () => true });
    h.ask('send_mail', 'a-sub-agent');
    expect(h.codex.client.respond).toHaveBeenCalledExactlyOnceWith(1, { action: 'accept', content: {} });
  });

  it.each([[0, { action: 'accept', content: {} }], [1, { action: 'decline', content: null }]])('is a yes or no when the guard did not ask (%i)', async (at, answer) => {
    const h = wired({ saidYes: () => false });
    h.ask('list_mail');
    await settle();
    const [, { question, options }] = h.publishPrompt.mock.calls[0];
    expect(question).toContain('my-mail: list_mail');
    expect(question).toContain('"to": "bob"');
    expect(h.session.codexPrompts.answer({ text: 'maybe' })).toBe(null);
    h.session.codexPrompts.answer({ choice: options[at].value });
    expect(h.codex.client.respond).toHaveBeenCalledExactlyOnceWith(1, answer);
  });

  it('stays as it was in every other session', async () => {
    const h = wired();
    h.ask('send_mail');
    await settle();
    expect(h.publishPrompt).not.toHaveBeenCalled();
    expect(h.codex.client.respond).toHaveBeenCalledExactlyOnceWith(1, { action: 'cancel', content: null });
  });
});
