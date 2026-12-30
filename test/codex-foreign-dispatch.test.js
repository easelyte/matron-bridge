// Behavioural tests for turns another person starts on a Codex session, through
// the real dispatch path: foreignSessions.inject -> sendToSession ->
// CodexAppServerSession.send -> the adapter's gate check -> the turn-exit
// handler. The index.js functions are lifted out of the source and run in a vm
// context with stubbed collaborators (as test/claude-steer-wiring.test.js does);
// the foreign-turn state, the guest builder and the Codex adapter are real, and
// the app-server is a fake client.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { CodexAppServerSession, codexInput } from '../lib/codex-app-session.js';
import { createGuest } from '../lib/codex-foreign-gate.js';
import { createForeignSessions } from '../lib/foreign-session.js';
import { isCompactCommand } from '../lib/compact-priority.js';
import { agentBlocks } from '../lib/queue-flush.js';
import { beginOrJoinTurn } from '../lib/turn-cause.js';
import { buildAgentHandoffPrompt, getPersistedAgentState, normalizeHistoryCursor, otherAgent, snapshotAgentState } from '../lib/agent-handoff.js';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const sourceOf = (name) => {
  const start = source.indexOf(`\nfunction ${name}(`) + 1;
  if (start === 0) throw new Error(`function ${name} not found in index.js`);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
};
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'new', 'await', 'async', 'super']);
const settle = () => new Promise((resolve) => setImmediate(resolve));

// The Codex session's handlers, as createCodexSessionForRoom registers them.
const handlerStart = source.indexOf("  codex.on('spawn', ({ child, args }) => {");
const handlers = source.slice(handlerStart, source.indexOf('\n\n  sessions.set(roomId, session);', handlerStart));
const noticeLine = source.match(/^const foreignGateNotice = .*$/m)[0];

const HOOK_KEY = '/<session-flags>/config.toml:pre_tool_use:0:0';
class FakeClient extends EventEmitter {
  constructor(state) {
    super();
    this.child = { pid: 1 };
    this.serverRequests = new Set();
    this.n = 0;
    this.initResult = { userAgent: 'matron_bridge/0.175.0 (Linux)' };
    this.connect = vi.fn(async () => this.initResult);
    this.close = vi.fn();
    this.request = vi.fn(async (method, params) => {
      if (method === 'config/read') return { config: { model: 'm', model_reasoning_effort: 'low' } };
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: params.threadId || `thread-${++this.n}`, turns: [], status: { type: 'idle' } } };
      if (method === 'turn/start') return { turn: { id: `turn-${++this.n}` } };
      if (method === 'configRequirements/read') return { requirements: null };
      if (method === 'hooks/list') {
        return { data: [{ hooks: state.gateLoaded ? [{ key: HOOK_KEY, eventName: 'preToolUse', enabled: true, trustStatus: 'trusted', currentHash: state.hash }] : [] }] };
      }
      return {};
    });
  }
}

// `platform`: the host the gate runs on. 'linux' is the supported path, whatever
// machine the tests run on; Windows is refused by design.
function setup({ flag = true, gateLoaded = true, platform = 'linux' } = {}) {
  const state = { gateLoaded, hash: null };
  const clients = [];
  const codex = new CodexAppServerSession({ cwd: '/w', threadId: 'user-thread', model: 'm',
    config: { mcp_servers: { 'ask-user': { command: 'node', enabled: true } } },
    clientFactory: () => { const c = new FakeClient(state); clients.push(c); return c; } });
  const session = { agent: 'codex', codex, alive: true, busy: false, roomId: 'sess-a', foreignTurn: null, queuedMessages: null, toolCalls: [], responseBuffer: '', turnCount: 0, totalUsage: { input_tokens: 0, output_tokens: 0, cache_read: 0 } };
  const notices = [];
  const sent = [];
  const sessions = new Map([[session.roomId, session]]);
  const context = {
    chatWork: { begun: () => {} },
    console, Date, JSON, Map, Set, Promise, Math, Number, String, Object, Array, Error, setTimeout, clearTimeout,
    setInterval: () => ({ unref() {} }), clearInterval: () => {},
    cwd: '/w', codex, session, sessions, path, __dirname: '/b', API_PORT: 9802, apiHeaderFileFor: () => '/t',
    buildAgentHandoffPrompt, getPersistedAgentState, normalizeHistoryCursor, otherAgent, AGENT_CLAUDE: 'claude',
    trimChatHistory: () => 0, persistSession: vi.fn(), debug: () => {},
    createGuest: (opts) => createGuest({ ...opts, platform }), codexInput, isCompactCommand, beginOrJoinTurn,
    AGENT_CODEX: 'codex', CODEX_APP_SERVER: true, CODEX_FOREIGN_TURNS: flag, CLAUDE_STEER_ENABLED: false, shuttingDown: false,
    accountLock: { isLocked: () => false },
    inflightMarker: { touch: vi.fn(), noteTurnStart: vi.fn(), noteTurnEnd: vi.fn() },
    journalConvoIdFor: () => 'convo',
    journalPublishNotice: vi.fn((c, t) => notices.push(t)),
    agentBlocks, contextFullToNative: () => null,
    applyPendingAgentHandoff: vi.fn((s, blocks) => ({ blocks: [{ type: 'text', text: `HANDOFF-OF-USER-CHAT\n${blocks[0].text}` }], pending: { toIndex: 3 } })),
    inflightTurnOrigin: (s) => ({ foreignPerson: s.foreignTurn?.person ?? null }),
    sendCallback: null,
    sendTextToSession: (s, text, opts) => context.sendToSession(s, [{ type: 'text', text }], opts),
  };
  context.foreignSessions = createForeignSessions({
    sharing: { personRoom: async () => ({ status: 404, data: {} }) },
    items: { get: async () => ({ status: 404, data: {} }), create: async () => ({ status: 201, data: { item: { id: 'it_1', num: 1 } } }), close: async () => ({ status: 200, data: {} }) },
    journalConvoIdFor: () => 'convo',
    sendText: (s, text) => context.sendTextToSession(s, text, { skipJournalMirror: true, foreign: true }),
    publishNotice: (c, t) => notices.push(t),
    isOccupied: () => false,
    flag: { set() {}, clear() {} },
    store: { load: () => ({}), save() {} },
    codexForeign: () => context.CODEX_FOREIGN_TURNS,
    gateBlocked: () => null,
  });
  const lifted = ['sendToSession', 'reportSessionSendFailure', 'codexGuestFor', 'finishCodexTurn', 'injectForeignRoomTurn', 'handleCodexEvent', 'recordConversationMessage', 'commitDispatchedUserTurn', 'hydrateAgentState'].map(sourceOf).join('\n')
    + `\n${noticeLine}\n${handlers}`;
  for (const [, name] of lifted.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (KEYWORDS.has(name) || name in context || ['sendToSession', 'reportSessionSendFailure', 'codexGuestFor', 'finishCodexTurn', 'injectForeignRoomTurn', 'handleCodexEvent', 'recordConversationMessage', 'commitDispatchedUserTurn', 'hydrateAgentState'].includes(name)) continue;
    context[name] = vi.fn();
  }
  for (const [name] of lifted.matchAll(/(?<![.\w$])[A-Z][A-Z0-9_]{2,}(?![\w$])/g)) if (!(name in context)) context[name] = null;
  context.beginOrJoinTurn = beginOrJoinTurn;
  context.journalPublishNotice = vi.fn((c, t) => notices.push(t));
  context.codexInput = codexInput;
  vm.createContext(context);
  vm.runInContext(lifted, context);
  state.hash = vm.runInContext('codexGuestFor(session).gate.hash', context);
  codex.on('turn-exit', () => {}); // the lifted handler is registered by the code above
  return { session, codex, context, clients, notices, sent, state };
}
const calls = (c, m) => c.request.mock.calls.filter(([name]) => name === m).map(([, p]) => p);
const order = (c) => c.request.mock.calls.map(([name]) => name);
const turn = { roomId: 'room-1', person: 'tim', role: 'guest', mission: null };

describe('a turn another person started, through the dispatch path', () => {
  it('runs as a guest turn: guest config on a thread of its own, the gate verified before turn/start', async () => {
    const h = setup();
    expect(h.context.foreignSessions.inject(h.session, '[room "room-1"] tim: hi', turn)).toBe(true);
    await settle();
    const client = h.clients[0];
    const [start] = calls(client, 'thread/start');
    expect(calls(client, 'thread/resume')).toEqual([]);
    expect(start).toMatchObject({ ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' });
    expect(start.config).toMatchObject({ web_search: 'disabled', 'features.code_mode': false, 'features.hooks': true });
    expect(start.config.hooks.PreToolUse[0].hooks[0].onFailure).toBe('block');
    const names = order(client);
    expect(names).toContain('configRequirements/read');
    expect(names.indexOf('hooks/list')).toBeGreaterThan(names.indexOf('thread/start'));
    expect(names.indexOf('hooks/list')).toBeLessThan(names.indexOf('turn/start'));
    expect(h.session.foreignTurn).not.toBe(null);
    expect(h.codex.guestActive).toBe(true);
    // The user's pending conversation handoff is not in the guest's input, and is not consumed.
    expect(h.context.applyPendingAgentHandoff).not.toHaveBeenCalled();
    expect(JSON.stringify(calls(client, 'turn/start')[0].input)).not.toContain('HANDOFF-OF-USER-CHAT');
    h.codex.kill();
  });

  it('a gate refusal posts the notice, starts no turn, and restores the session', async () => {
    const h = setup({ gateLoaded: false });
    h.context.foreignSessions.inject(h.session, '[room "room-1"] tim: hi', turn);
    await settle();
    expect(calls(h.clients[0], 'turn/start')).toEqual([]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatch(/Not delivered: a turn started by another person \(tim\) needs the bridge's safety gate.*did not load the bridge gate hook/);
    expect(h.session.busy).toBe(false);
    expect(h.session.foreignTurn).toBe(null);
    expect(h.session._codexGuestRefusal).toBe(null);
    expect(h.session._codexTurnFinished).toBe(true);
    expect(h.codex.guestActive).toBe(false);
    expect(h.codex.threadId).toBe('user-thread');
    h.codex.kill();
  });

  it('a refusal left over from an earlier turn is cleared when the next one starts', async () => {
    const h = setup();
    h.session._codexGuestRefusal = 'old reason';
    expect(h.context.sendToSession(h.session, [{ type: 'text', text: 'my own message' }])).toBe(true);
    await settle();
    expect(h.session._codexGuestRefusal).toBe(null);
    const [resume] = calls(h.clients[0], 'thread/resume');
    expect(resume).toMatchObject({ threadId: 'user-thread' });
    expect(resume.ephemeral).toBeUndefined();
    // The user's own turn still carries the handoff.
    expect(JSON.stringify(calls(h.clients[0], 'turn/start')[0].input)).toContain('HANDOFF-OF-USER-CHAT');
    h.codex.kill();
  });

  it('with the setting off, today\'s refusal stands: nothing is sent to Codex', async () => {
    const h = setup({ flag: false });
    expect(h.context.injectForeignRoomTurn(h.session, 'hi', { roomId: 'room-1', person: 'tim' })).toBe(false);
    expect(h.clients).toHaveLength(0);
    expect(h.session.foreignTurn).toBe(null);
    h.codex.kill();
  });

  it('a foreign send that reaches Codex with no guest thread is refused, never run on the user\'s own thread', async () => {
    const h = setup({ flag: false });
    // Armed and sent by a path that skipped the room-level refusal.
    expect(h.context.foreignSessions.inject(h.session, 'hi', turn)).toBe(false);
    await settle();
    expect(h.clients).toHaveLength(0);
    expect(h.session.busy).toBe(false);
    expect(h.session.foreignTurn).toBe(null);
    h.codex.kill();
  });

  it('on Windows the gate is refused with a notice, and no turn starts', async () => {
    const h = setup({ platform: 'win32' });
    h.context.foreignSessions.inject(h.session, '[room "room-1"] tim: hi', turn);
    await settle();
    expect(calls(h.clients[0], 'turn/start')).toEqual([]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatch(/Not delivered: a turn started by another person \(tim\).*not supported on Windows/);
    expect(h.session.foreignTurn).toBe(null);
    expect(h.codex.threadId).toBe('user-thread');
    h.codex.kill();
  });

  it('the result of an MCP call in a turn another person started reaches the Allow once error report', async () => {
    const h = setup();
    const spy = vi.spyOn(h.context.foreignSessions, 'onToolResult').mockResolvedValue(false);
    h.session.foreignTurn = turn;
    const done = (item) => h.context.handleCodexEvent(h.session, { type: 'item.completed', item: { type: 'mcp_tool_call', id: 'exec-1', ...item } });
    done({ status: 'failed', error: { message: 'boom' } });
    expect(spy).toHaveBeenLastCalledWith(h.session, { tool_use_id: 'exec-1', is_error: true, content: 'boom' });
    done({ status: 'completed', result: { isError: true, content: [{ type: 'text', text: 'Error: nope' }] } });
    expect(spy).toHaveBeenLastCalledWith(h.session, { tool_use_id: 'exec-1', is_error: true, content: 'Error: nope' });
    done({ status: 'completed', result: { content: [{ type: 'text', text: 'Sent.' }] } });
    expect(spy).toHaveBeenLastCalledWith(h.session, { tool_use_id: 'exec-1', is_error: false, content: 'Sent.' });
    spy.mockClear();
    h.session.foreignTurn = null;
    done({ status: 'failed', error: { message: 'boom' } });
    expect(spy).not.toHaveBeenCalled();
    h.codex.kill();
  });

  it('a guest turn\'s input and output never move the history cursor, and the pending handoff survives a restart', async () => {
    const h = setup();
    const { session, context } = h;
    // The user switched from Claude: three messages the Codex thread has not seen.
    session.chatHistory = [{ role: 'user', text: 'one' }, { role: 'assistant', text: 'two', agent: 'claude' }, { role: 'user', text: 'three' }];
    session._agentHistoryCursor = 0;
    const handoff = buildAgentHandoffPrompt({ fromAgent: 'claude', toAgent: 'codex', history: session.chatHistory, startIndex: 0, summary: '', workdir: '/w' });
    session._pendingAgentHandoff = handoff;
    const before = context.persistSession.mock.calls.length;

    // The guest turn: its input goes through the real dispatch (which commits it) ...
    context.foreignSessions.inject(session, '[room "room-1"] tim: hi', turn);
    await settle();
    // ... and its output is recorded the way flushResponse records it.
    context.recordConversationMessage(session, 'assistant', 'guest reply');
    expect(session.chatHistory).toHaveLength(3);
    expect(session._agentHistoryCursor).toBe(0);
    expect(session._pendingAgentHandoff).toBe(handoff);
    expect(context.persistSession.mock.calls.length).toBe(before);

    // The bridge stops mid-turn: what is saved is read back.
    const persisted = { chatHistory: session.chatHistory, agentSessions: { codex: snapshotAgentState(session, session._agentHistoryCursor) } };
    const reloaded = { agent: 'codex', chatHistory: persisted.chatHistory, codex: {}, totalUsage: {}, workdir: '/w' };
    context.hydrateAgentState(reloaded, persisted);
    expect(reloaded._agentHistoryCursor).toBe(0);
    expect(reloaded._pendingAgentHandoff).not.toBe(null);

    // The turn ends; the user's own next message is the first thing recorded.
    context.foreignSessions.end(session);
    context.recordConversationMessage(session, 'user', 'my own message');
    expect(session.chatHistory).toHaveLength(4);
    expect(session._agentHistoryCursor).toBe(4);
    h.codex.kill();
  });
});
