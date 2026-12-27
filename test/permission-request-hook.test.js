import { describe, expect, it, vi } from 'vitest';
import {
  answerPermissionRequest,
  parsePermissionRequestArgs,
  permissionRequestHookOutput,
  PERMISSION_REQUEST_PASSTHROUGH_TOOLS,
} from '../lib/permission-request-hook.js';
import { createPermissionRegistry, permissionRequestEntry, permissionRequestHookTimeoutS } from '../lib/permission-prompt.js';

// Claude's PermissionRequest hook for interactive sessions in auto mode: the
// same bridge routes and Matron card as print mode's permission_request tool.

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const hookInput = (tool_name, tool_input) => ({ hook_event_name: 'PermissionRequest', tool_name, tool_input });
const decision = (out) => out?.hookSpecificOutput?.decision;

function fakeBridge(responses) {
  const calls = [];
  const fetchImpl = vi.fn(async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : undefined, headers: opts.headers });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  });
  return { calls, fetchImpl };
}

function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}

const base = { port: '9802', room: 'room-1', headers: { 'X-Test': 'h' }, timeoutMs: 60_000 };

describe('answerPermissionRequest', () => {
  it('leaves question-style tools on Claude\'s own screen', async () => {
    const { fetchImpl } = fakeBridge([]);
    for (const tool of PERMISSION_REQUEST_PASSTHROUGH_TOOLS) {
      expect(await answerPermissionRequest({ ...base, hookInput: hookInput(tool, {}), fetchImpl })).toBeNull();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect([...PERMISSION_REQUEST_PASSTHROUGH_TOOLS].sort()).toEqual(['AskUserQuestion', 'ExitPlanMode']);
  });

  it('denies an input it cannot read and a hook it cannot place', async () => {
    const { fetchImpl } = fakeBridge([]);
    expect(decision(await answerPermissionRequest({ ...base, hookInput: {}, fetchImpl })).behavior).toBe('deny');
    expect(decision(await answerPermissionRequest({ ...base, port: 'x', hookInput: hookInput('Bash', { command: 'ls' }), fetchImpl })).behavior).toBe('deny');
    expect(decision(await answerPermissionRequest({ ...base, room: '', hookInput: hookInput('Bash', { command: 'ls' }), fetchImpl })).behavior).toBe('deny');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses an input the card could not show faithfully, before any card', async () => {
    const { fetchImpl } = fakeBridge([]);
    const out = await answerPermissionRequest({ ...base, hookInput: hookInput('Bash', { command: 'echo \u202Eevil' }), fetchImpl });
    expect(decision(out).behavior).toBe('deny');
    expect(decision(out).message).toMatch(/bidirectional/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('posts the exact tool input for the room, with the session\'s auth header', async () => {
    const { calls, fetchImpl } = fakeBridge([json(200, { behavior: 'allow' })]);
    const input = { command: 'rm -rf build', description: 'Clean' };
    const out = await answerPermissionRequest({ ...base, hookInput: hookInput('Bash', input), fetchImpl });
    expect(calls[0]).toMatchObject({ url: 'http://127.0.0.1:9802/permission-request', method: 'POST', body: { roomId: 'room-1', toolName: 'Bash', input } });
    expect(calls[0].headers).toMatchObject({ 'X-Test': 'h', 'Content-Type': 'application/json' });
    // A silent allow (an earlier "Always allow", or the classifier) runs exactly the input shown.
    expect(out).toEqual(permissionRequestHookOutput({ behavior: 'allow', updatedInput: input }));
  });

  it('passes on a policy deny and a refused request', async () => {
    let { fetchImpl } = fakeBridge([json(200, { behavior: 'deny', message: 'Blocked by policy.' })]);
    expect(decision(await answerPermissionRequest({ ...base, hookInput: hookInput('Bash', { command: 'ls' }), fetchImpl }))).toEqual({ behavior: 'deny', message: 'Blocked by policy.' });
    ({ fetchImpl } = fakeBridge([json(502, { error: 'x' })]));
    expect(decision(await answerPermissionRequest({ ...base, hookInput: hookInput('Bash', { command: 'ls' }), fetchImpl })).message).toMatch(/HTTP 502/);
    ({ fetchImpl } = fakeBridge([new Error('ECONNREFUSED')]));
    expect(decision(await answerPermissionRequest({ ...base, hookInput: hookInput('Bash', { command: 'ls' }), fetchImpl })).message).toMatch(/ECONNREFUSED/);
  });

  it('waits on the card and returns the user\'s answer', async () => {
    const c = clock();
    const input = { command: 'git push' };
    const { calls, fetchImpl } = fakeBridge([
      json(200, { requestId: 'req-1' }),
      json(200, { answered: false }),
      new Error('bridge restarting'),
      json(404, {}),
      json(200, { answered: true, behavior: 'allow' }),
    ]);
    const out = await answerPermissionRequest({ ...base, hookInput: hookInput('Bash', input), fetchImpl, ...c });
    expect(out).toEqual(permissionRequestHookOutput({ behavior: 'allow', updatedInput: input }));
    expect(calls.slice(1).every((x) => x.url === 'http://127.0.0.1:9802/permission-request/req-1' && x.method === 'GET')).toBe(true);
    expect(calls[1].headers).toMatchObject({ 'X-Test': 'h' });
  });

  it('denies on a Deny tap, and when nobody answers before the deadline', async () => {
    let c = clock();
    let { fetchImpl } = fakeBridge([json(200, { requestId: 'req-1' }), json(200, { answered: true, behavior: 'deny', message: 'No.' })]);
    expect(decision(await answerPermissionRequest({ ...base, hookInput: hookInput('Bash', { command: 'ls' }), fetchImpl, ...c }))).toEqual({ behavior: 'deny', message: 'No.' });
    c = clock();
    const forever = [json(200, { requestId: 'req-2' })];
    for (let i = 0; i < 200; i++) forever.push(json(200, { answered: false }));
    ({ fetchImpl } = fakeBridge(forever));
    const out = await answerPermissionRequest({ ...base, timeoutMs: 5_000, hookInput: hookInput('Bash', { command: 'ls' }), fetchImpl, ...c });
    expect(decision(out).behavior).toBe('deny');
    expect(decision(out).message).toMatch(/did not answer/);
  });

  it('treats a malformed POST answer as a deny', async () => {
    const { fetchImpl } = fakeBridge([json(200, { requestId: '' })]);
    expect(decision(await answerPermissionRequest({ ...base, hookInput: hookInput('Bash', { command: 'ls' }), fetchImpl })).behavior).toBe('deny');
  });
});

describe('hook wiring helpers', () => {
  it('reads only the baked-in arguments', () => {
    expect(parsePermissionRequestArgs(['--port', '9802', '--room', 'r', '--auth', '/f', '--timeout-ms', '300000'])).toEqual({ port: '9802', room: 'r', auth: '/f', timeoutMs: '300000' });
    expect(parsePermissionRequestArgs(['--port'])).toEqual({});
  });

  it('builds the PermissionRequest entry with a timeout that outlasts the card', () => {
    const entry = permissionRequestEntry({ hooksDir: '/opt/bridge/hooks', apiPort: 9802, roomId: 'room-1', apiHeaderFile: '/run/x/room-1.header', timeoutMs: 300000, platform: 'linux', execPath: '/usr/bin/node' });
    expect(entry.matcher).toBe('.*');
    expect(entry.hooks).toHaveLength(1);
    expect(entry.hooks[0].timeout).toBe(permissionRequestHookTimeoutS(300000));
    expect(entry.hooks[0].timeout * 1000).toBeGreaterThan(300000);
    expect(entry.hooks[0].command).toBe("node '/opt/bridge/hooks/permission-request.mjs' --port '9802' --room 'room-1' --auth '/run/x/room-1.header' --timeout-ms '300000'");
    const win = permissionRequestEntry({ hooksDir: 'C:\\bridge\\hooks', apiPort: 9802, roomId: 'room-1', timeoutMs: 300000, platform: 'win32', execPath: 'C:\\node.exe' });
    expect(win.hooks[0]).toMatchObject({ command: 'C:\\node.exe', args: ['C:\\bridge\\hooks\\permission-request.mjs', '--port', '9802', '--room', 'room-1', '--timeout-ms', '300000'] });
  });

  it('the registry names a request\'s room without collecting its verdict', () => {
    const reg = createPermissionRegistry({ setTimeout: () => 0, clearTimeout: () => {}, mintId: () => 'id-1' });
    const { id } = reg.create({ roomId: 'room-1', toolName: 'Bash' });
    expect(reg.roomOf(id)).toBe('room-1');
    reg.answer(id, 'allow', 'room-1');
    expect(reg.roomOf(id)).toBe('room-1');
    expect(reg.read(id)).toMatchObject({ answered: true, behavior: 'allow' });
    // A repeat poll still names the room, so it keeps the screen guarded.
    expect(reg.roomOf(id)).toBe('room-1');
    expect(reg.roomOf('nope')).toBeNull();
  });
});
