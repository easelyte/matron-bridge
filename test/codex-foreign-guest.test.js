import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { CodexAppServerSession } from '../lib/codex-app-session.js';
import { createGuest } from '../lib/codex-foreign-gate.js';

// A turn another person started runs in a thread of its own, and only after
// the gate is verified.
const settle = () => new Promise((resolve) => setImmediate(resolve));
class FakeClient extends EventEmitter {
  constructor(hookOk) {
    super();
    this.child = { pid: 1 };
    this.serverRequests = new Set();
    this.n = 0;
    this.initResult = { userAgent: 'matron_bridge/0.175.0 (Linux)' };
    this.connect = vi.fn(async () => this.initResult);
    this.request = vi.fn(async (method, params) => {
      if (method === 'config/read') return { config: { model: 'm', model_reasoning_effort: 'low', developer_instructions: 'USER PRIVATE', mcp_servers: { notes: {} } } };
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: params.threadId || `thread-${++this.n}`, turns: [], status: { type: 'idle' } }, model: params.model };
      if (method === 'turn/start') return { turn: { id: `turn-${++this.n}` } };
      if (method === 'configRequirements/read') return { requirements: null };
      if (method === 'hooks/list') return { data: [{ hooks: hookOk.v ? [{ key: '/<session-flags>/config.toml:pre_tool_use:0:0', eventName: 'preToolUse', enabled: true, trustStatus: 'trusted', currentHash: hookOk.hash }] : [] }] };
      return {};
    });
    this.close = vi.fn(() => { this.closed = true; });
  }
}
function setup() {
  // The Linux path, whatever the host: Windows is refused by design (below).
  const guest = createGuest({ hooksDir: '/b/hooks', apiPort: 9802, roomId: 'room-1', apiHeaderFile: '/t', execPath: '/n', platform: 'linux' });
  const hookOk = { v: true, hash: guest.gate.hash };
  const clients = [];
  const session = new CodexAppServerSession({ cwd: '/w', threadId: 'user-thread', model: 'm', developerInstructions: 'USER MEMORIES',
    config: { mcp_servers: { 'ask-user': { command: 'node', enabled: true } } }, clientFactory: () => { const c = new FakeClient(hookOk); clients.push(c); return c; } });
  const events = [], refused = [], exits = [];
  session.on('event', (e) => events.push(e));
  session.on('guest-refused', (r) => refused.push(r));
  session.on('turn-exit', (e) => exits.push(e));
  const text = [{ type: 'text', text: 'hi' }];
  const complete = () => clients.at(-1).emit('notification', { method: 'turn/completed', params: { threadId: session.threadId, turn: { id: session.turnId, status: 'completed' } } });
  return { session, guest, hookOk, clients, events, refused, exits, text, complete };
}
const calls = (c, m) => c.request.mock.calls.filter(([name]) => name === m).map(([, p]) => p);

describe('a guest turn', () => {
  it('starts a fresh ephemeral thread with the guest config and none of the user context', async () => {
    const h = setup();
    expect(h.session.send(h.text, { guest: h.guest })).toBe(true);
    await settle();
    const [start] = calls(h.clients[0], 'thread/start');
    expect(calls(h.clients[0], 'thread/resume')).toEqual([]);
    expect(start).toMatchObject({ ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' });
    expect(start.threadId).toBeUndefined();
    expect(start.config).toMatchObject({ web_search: 'disabled', 'features.code_mode': false, 'features.code_mode_host': false, 'features.hooks': true });
    expect(start.config.hooks.PreToolUse[0].hooks[0].onFailure).toBe('block');
    expect(start.developerInstructions).not.toMatch(/USER/);
    expect(h.session.guestActive).toBe(true);
    expect(h.session.threadId).not.toBe('user-thread');
    expect(h.events.some((e) => e.type === 'thread.started')).toBe(false);
    expect(calls(h.clients[0], 'turn/start')).toHaveLength(1);
    h.complete();
    expect(h.session.guestActive).toBe(false);
    expect(h.session.threadId).toBe('user-thread');
    h.session.kill();
  });

  it('the next ordinary turn resumes the user thread on a rebuilt connection, and guest turns never share a thread', async () => {
    const h = setup();
    h.session.send(h.text, { guest: h.guest }); await settle(); h.complete();
    h.session.send(h.text); await settle();
    expect(calls(h.clients[1], 'thread/resume')[0]).toMatchObject({ threadId: 'user-thread' });
    expect(calls(h.clients[1], 'thread/resume')[0].config['features.hooks']).not.toBe(true);
    h.complete();
    h.session.send(h.text, { guest: h.guest }); await settle();
    expect(h.clients.length).toBe(3);
    expect(calls(h.clients[2], 'thread/start')).toHaveLength(1);
    h.session.kill();
  });

  it('is refused, with no turn started, when the gate hook is not there', async () => {
    const h = setup();
    h.hookOk.v = false;
    h.session.send(h.text, { guest: h.guest }); await settle();
    expect(h.refused).toHaveLength(1);
    expect(h.refused[0]).toMatch(/did not load/);
    expect(calls(h.clients[0], 'turn/start')).toEqual([]);
    expect(h.exits).toHaveLength(1);
    expect(h.session.busy).toBe(false);
    expect(h.session.threadId).toBe('user-thread');
    h.session.kill();
  });

  it('an interrupt that arrives while the gate is being checked stops the turn before it starts', async () => {
    const h = setup();
    let release;
    const slow = { ...h.guest, verify: (ctx) => new Promise((resolve) => { release = () => resolve(h.guest.verify(ctx)); }) };
    h.session.send(h.text, { guest: slow }); await settle();
    expect(h.session.interrupt()).toBe(true);
    release(); await settle(); await settle();
    expect(calls(h.clients[0], 'turn/start')).toEqual([]);
    expect(h.session.busy).toBe(false);
    expect(h.exits).toHaveLength(1);
    expect(h.session.threadId).toBe('user-thread');
    h.session.kill();
  });

  it('is refused on an old Codex', async () => {
    const h = setup();
    const factory = h.session.clientFactory;
    h.session.clientFactory = (o) => { const c = factory(o); c.initResult = { userAgent: 'matron_bridge/0.174.0 (Linux)' }; return c; };
    h.session.send(h.text, { guest: h.guest }); await settle();
    expect(h.refused[0]).toMatch(/older than 0\.175\.0/);
    expect(calls(h.clients[0], 'turn/start')).toEqual([]);
    h.session.kill();
  });

  it('an ordinary turn is unchanged: user thread resumed, no guest config', async () => {
    const h = setup();
    h.session.send(h.text); await settle();
    const [resume] = calls(h.clients[0], 'thread/resume');
    expect(resume).toMatchObject({ threadId: 'user-thread', sandbox: 'workspace-write' });
    expect(resume.ephemeral).toBeUndefined();
    expect(resume.config.web_search).toBeUndefined();
    expect(h.refused).toEqual([]);
    h.session.kill();
  });

  it('is refused on Windows, where the gate hook is not supported, with no turn started', async () => {
    const h = setup();
    const win = createGuest({ hooksDir: '/b/hooks', apiPort: 9802, roomId: 'room-1', apiHeaderFile: '/t', execPath: '/n', platform: 'win32' });
    h.session.send(h.text, { guest: win }); await settle();
    expect(h.refused).toHaveLength(1);
    expect(h.refused[0]).toMatch(/not supported on Windows/);
    expect(calls(h.clients[0], 'turn/start')).toEqual([]);
    h.session.kill();
  });

  it.runIf(process.platform === 'win32')('on a Windows host the default guest is refused', async () => {
    const h = setup();
    const def = createGuest({ hooksDir: '/b/hooks', apiPort: 9802, roomId: 'room-1', apiHeaderFile: '/t', execPath: '/n' });
    h.session.send(h.text, { guest: def }); await settle();
    expect(h.refused[0]).toMatch(/Windows/);
    h.session.kill();
  });
});
