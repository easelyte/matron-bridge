import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GATE_HOOK_KEY } from '../lib/codex-foreign-gate.js';
import { chatProfile, checkStart, createStartCheck } from '../lib/people-chat-session-codex.js';
import { installedCodex } from './helpers/installed-codex.js';

const stub = fileURLToPath(new URL('./helpers/stub-chat-codex.mjs', import.meta.url));
const hooksDir = fileURLToPath(new URL('../hooks', import.meta.url));
const real = installedCodex();
let dir;
let server;
beforeEach(() => { dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'codex-check-test-')); });
afterEach(() => { server?.closeAllConnections(); server?.close(); server = null; vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

function install(version, check = 'pass') {
  fs.writeFileSync(path.join(dir, 'check-mode'), JSON.stringify({ version, check }));
  const cli = path.join(dir, 'codex');
  fs.rmSync(cli, { force: true });
  fs.writeFileSync(cli, `#!${process.execPath}\nimport(${JSON.stringify(stub)}).then(s => s.runChatCodex(${JSON.stringify(dir)}));\n`, { mode: 0o755 });
  return cli;
}

describe('the check before a people chat session starts with Codex', () => {
  it.each([
    ['pass', null],
    ['planted', 'Codex read instructions from the chat’s folder'],
    ['hook', 'Codex read instructions from the chat’s folder'],
    ['untrusted', 'Codex does not trust the bridge gate hook (untrusted)'],
    ['no-guard', 'Codex did not ask before a tool call'],
    // Its hook doesn't say which call it is about.
    ['no-id', 'Codex did not ask before a tool call'],
    ['no-deny', 'Codex ran a blocked tool call'],
    ['no-skills', 'Codex did not load your own skills'],
    ['no-apart', 'Codex left out what the other person wrote'],
    ['apart-skill', 'Codex loaded a skill the other person named'],
    ['typed', 'Codex has a terminal in a turn that asks before each command'],
    ['web', 'Codex has more than documents in a turn that may use nothing else'],
    ['unlimited', 'Codex has more than documents in a turn that may use nothing else'],
    ['settings', 'Codex changed your settings'],
    ['error', 'Codex did not finish the check'],
  ])('reads what Codex really does: %s', async (mode, problem) => {
    expect(await checkStart({ cli: install('0.177.1', mode), tempDir: dir })).toBe(problem);
    expect(fs.readdirSync(dir).filter(name => name.startsWith('matron-chat-check-'))).toEqual([]);
  }, 20_000);

  it('fails when Codex hangs, is missing or is too old', async () => {
    expect(await checkStart({ cli: install('0.177.1', 'hang'), tempDir: dir, timeoutMs: 1500 })).toBe('Codex did not finish the check');
    expect(await checkStart({ cli: path.join(dir, 'none'), tempDir: dir })).toBe('Codex did not finish the check');
    const check = createStartCheck({ file: path.join(dir, 'state', 'check.json'), home: dir, cli: install('0.177.0'), log: { warn: vi.fn() } });
    expect(await check.ensure()).toBe('Codex 0.177.0 is older than 0.177.1');
    expect(check.passed()).toBe(false);
  }, 20_000);

  it('is remembered for this version, and made again for another one', async () => {
    fs.mkdirSync(path.join(dir, 'state'));
    const check = createStartCheck({ file: path.join(dir, 'state', 'check.json'), home: dir, cli: install('0.177.1'), log: { warn: vi.fn() } });
    const checks = () => fs.readFileSync(path.join(dir, 'checks'), 'utf8').trim().split('\n').length;
    expect([await check.ensure(), await check.ensure(), check.passed()]).toEqual([null, null, true]);
    expect(checks()).toBe(4);
    install('0.178.0', 'planted');
    expect(check.passed()).toBe(false);
    expect(await check.ensure()).toBe('Codex read instructions from the chat’s folder');
    expect(checks()).toBe(8);
  }, 20_000);

  it('is offered while another version is checked, but not for what another agent passed', async () => {
    const file = path.join(dir, 'state', 'check.json');
    fs.mkdirSync(path.dirname(file));
    const make = cli => createStartCheck({ file, home: dir, cli, log: { warn: vi.fn() } });
    await make(install('0.177.1')).ensure();
    const next = make(install('0.178.0', 'planted'));
    expect([next.passed(), next.offers()]).toEqual([false, true]);
    await next.ensure();
    expect(next.offers()).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ agent: 'Claude', build: 'x', version: '2.0.0', installation: 'y' }));
    expect(make(install('0.177.1')).offers()).toBe(false);
  }, 20_000);

  it.skipIf(!real)('passes for the installed Codex', async () => {
    expect(await checkStart({ cli: real })).toBe(null);
  }, 90_000);
});

describe('the thread of a people chat session', () => {
  const guard = { hooksDir, apiPort: 1, roomId: 'room' };
  const rpc = answers => async method => answers[method];

  it('trusts nothing in the folder, and keeps the person\'s own choice of skills', async () => {
    const mine = { path: '/Users/sam/.agents/skills/loud/SKILL.md', enabled: false };
    const planted = path.join(dir, '.agents/skills/x/SKILL.md');
    const config = await chatProfile({ cwd: dir, guard }).config({ rpc: rpc({
      'skills/list': { data: [{ skills: [{ path: planted, scope: 'user' }, { path: '/elsewhere/SKILL.md', scope: 'repo' }, { path: '/Users/sam/.agents/skills/own/SKILL.md', scope: 'user' }] }] },
      'config/read': { config: { skills: { config: [mine] } } },
    }) });
    expect(config).toMatchObject({ projects: { [dir]: { trust_level: 'untrusted' } }, project_doc_max_bytes: 0, 'features.hooks': true, 'features.goals': false });
    expect(config.skills.config).toEqual([mine, { path: '/elsewhere/SKILL.md', enabled: false }, { path: planted, enabled: false }]);
    // One that only runs in the folder has no guard to ask.
    const plain = chatProfile({ cwd: dir });
    expect(plain.verify).toBeUndefined();
    expect(await plain.config({ rpc: rpc({ 'skills/list': { data: [] }, 'config/read': {} }) })).not.toHaveProperty('hooks');
  });

  it('has the document tools alone in a limited turn, whatever else the person has set up', async () => {
    const settings = { config: { skills: { config: [] }, mcp_servers: { linear: { command: 'x', tool_timeout_sec: '' } }, plugins: { 'a@b': { enabled: true } }, web_search: 'live' } };
    const profile = chatProfile({ cwd: dir, guard });
    const config = await profile.config({ limited: true, config: { mcp_servers: { 'ask-user': { command: 'node' }, 'show-file': { command: 'node' } } }, rpc: rpc({ 'skills/list': { data: [{ skills: [{ scope: 'repo', path: `${dir}/x` }] }] }, 'config/read': settings }) });
    expect(config).toMatchObject({ web_search: 'disabled', 'features.shell_tool': false, 'features.unified_exec': false, 'features.sleep_tool': false, 'features.apps': false, 'features.plugins': false, 'features.hooks': true, 'features.goals': false, project_doc_max_bytes: 0,
      plugins: { 'a@b': { enabled: false } }, skills: { include_instructions: false, config: [{ path: `${dir}/x`, enabled: false }] }, hooks: { PreToolUse: [{ matcher: '*' }] }, projects: { [dir]: { trust_level: 'untrusted' } } });
    expect(config.mcp_servers).toEqual({ linear: { enabled: false }, 'show-file': { enabled: false }, 'ask-user': { command: 'node', enabled: true, default_tools_approval_mode: 'approve',
      enabled_tools: ['docs_create', 'docs_read', 'docs_edit', 'docs_shared_read', 'docs_shared_edit', 'chat_post', 'chat_read', 'chat_file_get'] } });
    expect(profile.limitedWords).toMatch(/^\[Matron: this chat allows only the documents shared or made here, .*Never suggest a restart, a flag or a browser/);
    // An administrator's settings that keep the web on end it before it starts.
    const { trusted_hash: currentHash } = config.hooks.state[GATE_HOOK_KEY];
    const listed = { 'hooks/list': { data: [{ hooks: [{ key: GATE_HOOK_KEY, eventName: 'preToolUse', enabled: true, trustStatus: 'trusted', currentHash }] }] } };
    const verify = (limited, requirements) => profile.verify({ limited, threadId: 't', rpc: rpc({ ...listed, 'configRequirements/read': { requirements } }) });
    expect(await verify(true, null)).toBe(null);
    expect(await verify(true, { allowedWebSearchModes: ['live'] })).toContain('web search');
    expect(await verify(false, { allowedWebSearchModes: ['live'] })).toBe(null);
  });

  it('has no web and no terminal in a turn whose person is asked first', async () => {
    let asks = true;
    const profile = chatProfile({ cwd: dir, guard, asks: async () => asks });
    const answers = requirements => rpc({ 'skills/list': { data: [] }, 'config/read': {}, 'configRequirements/read': { requirements }, 'hooks/list': { data: [] } });
    expect(await profile.config({ rpc: answers() })).toMatchObject({ web_search: 'disabled', 'tools.web_search': false, 'features.unified_exec_tty': false });
    expect(await profile.verify({ threadId: 't', rpc: answers({ featureRequirements: { unified_exec_tty: true } }) })).toBe('your administrator turned terminals on');
    expect(await profile.verify({ threadId: 't', rpc: answers({ featureRequirements: { unified_exec_tty: false } }) })).not.toContain('administrator');
    asks = false;
    const open = await profile.config({ rpc: answers() });
    for (const name of ['web_search', 'features.unified_exec_tty']) expect(open).not.toHaveProperty([name]);
    expect(await profile.verify({ threadId: 't', rpc: answers({ featureRequirements: { unified_exec_tty: true } }) })).not.toContain('administrator');
  });

  it('does not start without a list of skills, or with a problem of the CLI', async () => {
    await expect(chatProfile({ cwd: dir, guard }).config({ rpc: rpc({ 'skills/list': {} }) })).rejects.toThrow('did not say which skills');
    const asked = vi.fn();
    await expect(chatProfile({ cwd: dir, guard, ensure: async () => 'it is another one' }).config({ rpc: asked })).rejects.toThrow('it is another one');
    expect(asked).not.toHaveBeenCalled();
  });

  it('gives its hook longer than the card has', async () => {
    vi.stubEnv('PERMISSION_PROMPT_TIMEOUT_MS', '900000');
    const { hooks } = await chatProfile({ cwd: dir, guard }).config({ rpc: rpc({ 'skills/list': { data: [] }, 'config/read': {} }) });
    expect(hooks.PreToolUse).toEqual([{ matcher: '*', hooks: [expect.objectContaining({ timeout: 960, onFailure: 'block', command: expect.stringContaining("'--wait' '900000'") })] }]);
    expect(hooks.state[GATE_HOOK_KEY]).toMatchObject({ enabled: true });
  });
});

describe('the guard hook of Codex', () => {
  const seen = [];
  async function hook(reply, call, wait = '900000') {
    seen.length = 0;
    server?.close();
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; }).on('end', () => {
        const body = raw && JSON.parse(raw);
        seen.push([req.url, body]);
        const [status, data] = reply(req.url, body, seen.length);
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      });
    });
    await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
    vi.stubEnv('PERMISSION_PROMPT_TIMEOUT_MS', wait);
    const { hooks } = await chatProfile({ cwd: dir, guard: { hooksDir, apiPort: server.address().port, roomId: 'room \'1' } })
      .config({ rpc: async method => (method === 'skills/list' ? { data: [] } : {}) });
    const child = spawn(hooks.PreToolUse[0].hooks[0].command, { shell: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stdin.end(JSON.stringify(call));
    await new Promise(resolve => { child.on('close', resolve); });
    return out ? JSON.parse(out).hookSpecificOutput : 'goes on';
  }
  const save = { tool_name: 'mcp__ask_user__memory_save', tool_input: { name: 'x' }, cwd: '/tmp' };

  it('lets a call go on, or blocks it, as the bridge says', async () => {
    expect(await hook(() => [200, { decision: 'allow' }], { tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '/tmp' })).toBe('goes on');
    expect(seen).toEqual([['/people-chat-check', { roomId: 'room \'1', call: { tool: 'other', cwd: '/tmp', command: 'ls' } }]]);
    for (const other of [[200, { decision: 'deny' }], [200, {}], [404, {}], [500, { decision: 'allow' }]]) {
      expect(await hook(() => other, save)).toMatchObject({ permissionDecision: 'deny' });
    }
    expect(await hook(() => [200, { decision: 'allow' }], {})).toMatchObject({ permissionDecision: 'deny' });
  }, 30_000);

  it('holds a call until its person answered the card', async () => {
    const card = behavior => (url, _body, count) => (url === '/people-chat-check' ? [200, { decision: 'ask' }]
      : url === '/permission-request' ? [200, { requestId: 'p1' }] : count < 4 ? [200, { answered: false }] : [200, { answered: true, behavior, message: 'Not that.' }]);
    expect(await hook(card('allow'), save)).toBe('goes on');
    expect(seen.slice(1)).toEqual([['/permission-request', { roomId: 'room \'1', toolName: 'mcp__ask-user__memory_save', input: { name: 'x' } }], ['/permission-request/p1', ''], ['/permission-request/p1', '']]);
    expect(await hook(card('deny'), save)).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Not that.' });
    // The words of a document are on no card.
    await hook(card('deny'), { tool_name: 'mcp__ask_user__docs_edit', tool_input: { doc_id: 'd1', markdown: 'WORDS' } });
    expect(seen[1][1].input).toEqual({ doc_id: 'd1' });
  }, 30_000);

  it('blocks a call whose card is not answered, or can\'t be shown', async () => {
    const never = url => (url === '/people-chat-check' ? [200, { decision: 'ask' }] : url === '/permission-request' ? [200, { requestId: 'p1' }] : [200, { answered: false }]);
    expect(await hook(never, save, '1500')).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('in time') });
    expect(await hook(url => (url === '/people-chat-check' ? [200, { decision: 'ask' }] : [502, {}]), save)).toMatchObject({ permissionDecision: 'deny' });
  }, 30_000);
});
