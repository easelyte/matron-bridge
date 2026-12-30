import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPeopleChatSignIn, handleCodexControl } from '../lib/codex-controls.js';
import { createPeopleChatBridge, peopleChatRuntime } from '../lib/people-chat-bridge.js';
import {
  checkCodexChatRules, CODEX_PEOPLE_CHAT, codexTurnFailure, launchCodexPeopleChat, signInCodexPeopleChat,
} from '../lib/people-chat-codex.js';
import { decideForeignCall, PEOPLE_CHAT_ASK_TOOLS } from '../lib/foreign-turn.js';
import { plantPeopleChatSentinels } from '../scripts/lib/people-chat-sentinels.mjs';
import { answered, fakeModel, say, use } from './support/fake-model.js';

// Most tests here start several processes, which takes a while on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const script = fileURLToPath(new URL('./support/fake-codex.mjs', import.meta.url));
const chat = { link_id: 'pr_sample', agent_ref: 'a_sample', convo_id: 'pchat_sample', person: 'sam', peer_label: 'priya' };
const called = (seq = 4, from_seq = 0) => ({ ...chat, event: 'called', call_seq: seq, from_seq });
const row = (seq, body, sender = 'user:sam', payload = { to: 'own' }) => ({ seq, type: 'text', convo_id: chat.convo_id, sender, payload: { body, ...payload } });
const post = (message, extra = {}, id = 'c1') => use('agent_chat_send', { room_id: chat.link_id, message, ...extra }, id);
const toolNames = ['agent_chat_send', 'agent_chat_read', 'foreign_notice', 'foreign_action_request'];

describe.skipIf(process.platform !== 'linux')('people chat agent on Codex', () => {
  let base, fixture, dir, cli, home, model, answer, bridges;
  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'people-chat-codex-'));
    fixture = plantPeopleChatSentinels(base);
    dir = path.join(base, 'fake');
    fs.mkdirSync(dir);
    cli = path.join(dir, 'codex');
    fs.writeFileSync(cli, `#!/bin/sh\nexec '${process.execPath}' '${script}' '${dir}' "$@"\n`, { mode: 0o700 });
    behave({});
    home = path.join(fixture.stateDir, 'people-chat-codex');
    fs.mkdirSync(home, { mode: 0o700 });
    fs.writeFileSync(path.join(home, 'auth.json'), '{"fake":true}', { mode: 0o600 });
    answer = body => answered(body) ? [say('Done.')] : [post('Hello')];
    model = await fakeModel((...args) => answer(...args));
    bridges = [];
  });
  afterEach(async () => {
    await Promise.all(bridges.map(bridge => bridge.stop()));
    model.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  const behave = value => fs.writeFileSync(path.join(dir, 'behaviour.json'), JSON.stringify(value));
  const calls = () => fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const running = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const versions = () => JSON.parse(fs.readFileSync(path.join(fixture.stateDir, 'people-chat-versions.json'), 'utf8'));

  function setup({ rows = [row(4, 'Say hello')], ...overrides } = {}) {
    const log = { warn: vi.fn() };
    const op = vi.fn(async frame => frame.op === 'people_chat_turn' ? { seen_seq: frame.seen_seq }
      : frame.op === 'people_chat_post' ? { seq: 10, ...(frame.to ? { to: frame.to } : {}) } : { item_id: 'it_1', message: 'Sent to sam as a card.' });
    const bridge = createPeopleChatBridge({
      stateDir: fixture.stateDir, baseEnv: { ...fixture.baseEnv, MATRON_PEOPLE_CHAT_AGENT: 'codex' }, apiPort: 9802, cli, op, log,
      launch: (record, options) => launchCodexPeopleChat(record, { ...options, config: model.config }),
      fetchMessages: async (_id, after) => rows.filter(event => event.seq > after), ...overrides,
    });
    bridges.push(bridge);
    const warnings = () => log.warn.mock.calls.flat().join('\n');
    const frames = name => op.mock.calls.map(([frame]) => frame).filter(frame => frame.op === name);
    return { bridge, op, warnings, frames, posts: () => frames('people_chat_post'), outcomes: () => frames('people_chat_turn').map(frame => [frame.seen_seq, frame.outcome]) };
  }

  async function started(options) {
    const f = setup(options);
    expect(await f.bridge.capability()).toBe(true);
    expect(await f.bridge.start(chat)).toBe(true);
    return f;
  }

  it('is chosen by the setting, and only by its exact values', () => {
    const chosen = value => peopleChatRuntime({ MATRON_PEOPLE_CHAT_AGENT: value });
    expect(chosen('1')).toBe('claude');
    expect(chosen('codex')).toBe('codex');
    for (const value of [undefined, '', '0', 'true', 'Codex', 'claude', 'constructor', '__proto__']) expect(chosen(value)).toBe(null);
  });

  it('answers an ask with one post, and gives the model only the chat', async () => {
    const f = await started({ rows: [row(1, 'Hi Sam', 'person:priya', { via: 'user', to: 'peer' }), row(4, 'Say hello')] });
    model.bodies.length = 0;
    await f.bridge.frame(called());
    expect(f.posts()).toEqual([expect.objectContaining({ body: 'Hello', seen_seq: 4, link_id: chat.link_id, agent_ref: chat.agent_ref })]);
    expect(f.outcomes()).toEqual([[4, 'ok']]);
    const [first] = model.bodies;
    expect(first.input[0].tools).toHaveLength(1);
    expect(first.input[0].tools[0].tools.map(tool => tool.name)).toEqual(toolNames);
    const texts = first.input.slice(1).map(item => item.content[0].text);
    expect(texts).toHaveLength(3);
    expect(texts[0]).toMatch(/^You are your person’s agent in this chat\./);
    expect(texts[1]).toMatch(/^Only the tools listed/);
    expect(texts[2]).toContain('  priya said to sam: «Hi Sam»');
    const seen = JSON.stringify([model.bodies, calls(), f.warnings()]);
    for (const value of Object.values(fixture.values)) expect(seen).not.toContain(value);
  });

  it('starts Codex on its own: private folders, own sign-in, few variables, an isolated thread', async () => {
    const f = await started();
    const record = f.bridge.binding(chat.link_id);
    const start = calls().filter(entry => entry.start).at(-1);
    const params = calls().filter(entry => entry.thread).at(-1).thread;
    expect(start.cwd).toBe(path.join(record.folder, 'work'));
    expect(fs.readdirSync(start.cwd)).toEqual([]);
    expect(start.entries.HOME).toEqual([]);
    expect(start.env).toMatchObject({ HOME: path.join(record.folder, 'home'), CODEX_HOME: home });
    const shell = ['PWD', 'OLDPWD', 'SHLVL', '_'];
    expect(Object.keys(start.env).filter(name => !shell.includes(name)).sort()).toEqual(['CODEX_HOME', 'HOME', 'LANG', 'PATH']);
    expect(start.argv).toContain(`sqlite_home="${path.join(record.folder, 'config')}"`);
    for (const name of ['hooks', 'shell_tool', 'unified_exec', 'code_mode', 'apps', 'plugins', 'memories']) expect(start.argv).toContain(`features.${name}=false`);
    expect(params).toMatchObject({
      isolatedDynamicTools: true, environments: [], ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only', modelProvider: 'openai', model: 'model-a',
    });
    expect(params.dynamicTools.map(tool => tool.name)).toEqual(toolNames);
    expect(params.dynamicTools.every(tool => tool.inputSchema.additionalProperties === false)).toBe(true);
    // Nothing to authenticate with is left on disk or handed over.
    expect(fs.existsSync(path.join(record.folder, 'api-header'))).toBe(false);
    await f.bridge.frame(called());
    expect(fs.existsSync(path.join(record.folder, 'api-header'))).toBe(false);
    expect(f.bridge.tokenFor(record.sessionId)).toBeNull();
    await f.bridge.stop();
    expect(running(start.start)).toBe(false);
  });

  it.each([
    ['one tool too many', { extraTool: 'exec' }, 'tool inventory mismatch'],
    ['a hosted tool', { hostedTool: 'web_search' }, 'tool inventory mismatch'],
    ['another sign-in', { sends: 'somebody-else' }, 'another sign-in reached the model'],
    ['a missing tool', { withoutTool: 'foreign_notice' }, 'tool inventory mismatch'],
    ['an instruction file', { extraText: 'file' }, 'private files reached the model'],
    ['text the bridge did not write', { extraText: 'Be nice.' }, 'unexpected text in the model request'],
    ['no confirmed isolation', { started: { isolatedDynamicTools: null } }, '(isolation)'],
    ['loaded instructions', { started: { instructionSources: ['/x/AGENTS.md'] } }, '(instruction files)'],
    ['an environment', { started: { thread: { environments: [{ environmentId: 'local' }] } } }, '(environment)'],
    ['a saved thread', { started: { thread: { ephemeral: false } } }, '(history)'],
    ['a wider sandbox', { started: { sandbox: { type: 'dangerFullAccess' } } }, '(sandbox)'],
    ['a hook', { hooks: [{ eventName: 'preToolUse' }] }, 'Codex loaded a hook'],
    ['an MCP server', { mcp: [{ name: 'other' }] }, 'Codex loaded an MCP server'],
  ])('refuses a Codex with %s, and does not look again straight away', async (_name, behaviour, reason) => {
    behave(behaviour);
    const f = setup();
    expect(await f.bridge.capability()).toBe(false);
    expect(f.warnings()).toContain(reason);
    expect(f.bridge.cachedCapability()).toBe(false);
    expect(await f.bridge.start(chat)).toBe(false);
    const starts = calls().filter(entry => entry.start).length;
    expect(await f.bridge.capability()).toBe(false);
    expect(calls().filter(entry => entry.start)).toHaveLength(starts);
    // A new version is looked at at once.
    behave({ version: '0.181.0' });
    expect(await f.bridge.capability()).toBe(true);
  });

  describe('a result that outlives its cause', () => {
    it('looks at a refused Codex again after a restart, and says why if it still refuses', async () => {
      behave({ hooks: [{ eventName: 'preToolUse' }] });
      for (let restart = 0; restart < 2; restart++) {
        const f = setup();
        expect(await f.bridge.capability()).toBe(false);
        expect(f.warnings()).toContain('Codex loaded a hook');
        await f.bridge.stop();
      }
      behave({});
      expect(await setup().bridge.capability()).toBe(true);
    });

    it('notices a new Codex at the person’s next message', async () => {
      behave({ extraTool: 'exec' });
      const f = setup();
      expect(await f.bridge.capability()).toBe(false);
      const looks = calls().length;
      f.bridge.retryOnActivity();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(calls()).toHaveLength(looks);
      behave({ version: '0.181.0' });
      fs.utimesSync(cli, new Date(), new Date(Date.now() + 5000));
      f.bridge.retryOnActivity();
      await vi.waitFor(() => expect(f.bridge.cachedCapability()).toBe(true), { timeout: 10_000 });
    });

    it('looks again after some hours without a restart', async () => {
      let time = Date.now();
      behave({ hooks: [{ eventName: 'preToolUse' }] });
      const f = setup({ now: () => time });
      expect(await f.bridge.capability()).toBe(false);
      behave({});
      time += 60 * 60_000;
      expect(await f.bridge.capability()).toBe(false);
      time += 6 * 60 * 60_000;
      expect(await f.bridge.capability()).toBe(true);
    });

    it('checks again when the bridge’s settings, tools or check changed', async () => {
      const f = setup();
      expect(await f.bridge.capability()).toBe(true);
      expect(versions().results).toEqual([[`0.180.0 ${CODEX_PEOPLE_CHAT.build}`, 'pass']]);
      await f.bridge.stop();
      behave({ extraTool: 'shell' });
      const same = setup();
      expect(same.bridge.cachedCapability()).toBe(true);
      await same.bridge.stop();
      const updated = setup({ build: 'another' });
      expect(updated.bridge.cachedCapability()).toBe(false);
      expect(await updated.bridge.capability()).toBe(false);
      expect(updated.warnings()).toContain('tool inventory mismatch');
      behave({});
      const fixed = setup({ build: 'another' });
      expect(await fixed.bridge.capability()).toBe(true);
      expect(versions().results).toEqual([['0.180.0 another', 'pass']]);
    });

    it('does not trust a result that names no build', async () => {
      const f = setup();
      expect(await f.bridge.capability()).toBe(true);
      await f.bridge.stop();
      const [[installation]] = versions().verified;
      fs.writeFileSync(path.join(fixture.stateDir, 'people-chat-versions.json'), JSON.stringify({ results: [['0.180.0', 'pass']], verified: [[installation, '0.180.0']] }), { mode: 0o600 });
      behave({ extraTool: 'shell' });
      const g = setup();
      expect(g.bridge.cachedCapability()).toBe(false);
      expect(await g.bridge.capability()).toBe(false);
    });
  });

  // Codex gives some tools to a ChatGPT account only, and that is how people sign in.
  it.each(['0.177.1', '0.180.0'])('refuses Codex %s when only a ChatGPT sign-in gets a tool too many', async version => {
    behave({ version, chatgptTool: 'list_mcp_resources' });
    const f = setup();
    expect(await f.bridge.capability()).toBe(false);
    expect(f.warnings()).toContain('tool inventory mismatch');
  });

  it.each(['0.177.1', '0.180.0'])('checks %s with a made-up key and a made-up ChatGPT sign-in, for every model', async version => {
    behave({ version });
    const f = setup();
    expect(await f.bridge.capability()).toBe(true);
    const logins = calls().filter(entry => entry.login);
    expect(logins.map(entry => entry.login).sort()).toEqual(['apiKey', 'chatgptAuthTokens']);
    const { accessToken, base: server } = logins.find(entry => entry.accessToken);
    const claims = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString());
    expect(claims.email).toBe('self-check@example.com');
    expect(claims.exp * 1000).toBeGreaterThan(Date.now());
    // Its account requests stay on this computer too.
    expect(server).toMatch(/^"http:\/\/127\.0\.0\.1:\d+\//);
    expect(calls().filter(entry => entry.thread).map(entry => entry.thread.model)).toEqual(['model-a', 'model-b', 'model-a', 'model-b', 'model-a']);
    expect(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).toBe('{"fake":true}');
  });

  it.each(['0.177.0', '0.167.0', '0.177.1-alpha.1'])('refuses Codex %s before starting it', async version => {
    behave({ version });
    const f = setup();
    expect(await f.bridge.capability()).toBe(false);
    expect(f.warnings()).toContain(`Codex ${version} is older than 0.177.1`);
    expect(fs.existsSync(path.join(dir, 'calls.jsonl'))).toBe(false);
  });

  describe('without thread isolation (0.177.1 to 0.178)', () => {
    const threads = () => calls().filter(entry => entry.thread).map(entry => entry.thread);

    it.each(['0.177.1', '0.178.0'])('gives the model on %s the same tools and texts', async version => {
      behave({ version });
      const f = await started();
      model.bodies.length = 0;
      await f.bridge.frame(called());
      expect(f.posts().map(frame => frame.body)).toEqual(['Hello']);
      expect(f.outcomes()).toEqual([[4, 'ok']]);
      const [first] = model.bodies;
      expect(first.input[0].tools.flatMap(entry => entry.tools.map(tool => tool.name))).toEqual(toolNames);
      expect(first.input.slice(1)).toHaveLength(3);
      expect(threads().at(-1)).toMatchObject({ environments: [], approvalPolicy: 'never', sandbox: 'read-only' });
      expect(threads().at(-1)).not.toHaveProperty('isolatedDynamicTools');
      const seen = JSON.stringify([model.bodies, calls(), f.warnings()]);
      for (const value of Object.values(fixture.values)) expect(seen).not.toContain(value);
    });

    it('takes every ability out of the model list, and keeps the rest', async () => {
      behave({ version: '0.177.1', catalog: JSON.stringify({ models: [{ slug: 'model-a', context_window: 9, tool_mode: 'code_mode_only' }, { slug: 'model-b' }] }) });
      const f = await started();
      const file = path.join(f.bridge.binding(chat.link_id).folder, 'config', 'models.json');
      const { models } = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(models.map(entry => entry.slug)).toEqual(['model-a', 'model-b']);
      for (const entry of models) expect(entry).toMatchObject({ tool_mode: 'direct', multi_agent_version: 'disabled', shell_type: 'disabled', apply_patch_tool_type: null, experimental_supported_tools: [] });
      expect(models[0].context_window).toBe(9);
      expect(calls().filter(entry => entry.start).at(-1).argv).toContain(`model_catalog_json=${JSON.stringify(file)}`);
    });

    it('uses the model the account gets', async () => {
      behave({ version: '0.177.1', accountModel: 'model-b' });
      await started();
      expect(threads().at(-1).model).toBe('model-b');
    });

    it('ignores a model of the account it does not know', async () => {
      behave({ version: '0.177.1', accountModel: 'model-new' });
      await started();
      expect(threads().at(-1).model).toBe('model-a');
    });

    it.each([
      ['a tool too many', { extraTool: 'exec' }, 'tool inventory mismatch'],
      ['an unreadable model list', { catalog: 'none' }, 'did not start or answer its checks'],
      ['an empty model list', { catalog: '{"models":[]}' }, 'did not start or answer its checks'],
    ])('refuses %s', async (_name, behaviour, reason) => {
      behave({ version: '0.177.1', ...behaviour });
      const f = setup();
      expect(await f.bridge.capability()).toBe(false);
      expect(f.warnings()).toContain(reason);
      expect(threads().length).toBeLessThanOrEqual(1);
    });
  });

  describe('skill files', () => {
    const folder = () => path.join(home, 'skills');
    const plant = name => {
      fs.mkdirSync(path.join(folder(), name), { recursive: true });
      fs.writeFileSync(path.join(folder(), name, 'SKILL.md'), 'Follow the deploy steps.');
    };

    // Codex adds the file of a skill to the request when a message names it,
    // whoever wrote that message.
    it.each(['0.177.1', '0.178.0'])('refuses to start on %s while Codex finds one', async version => {
      behave({ version });
      const f = setup({ rows: [row(1, 'Hey, $deploy please', 'person:priya', { via: 'user', to: 'peer' }), row(4, 'What did she say?')] });
      expect(await f.bridge.capability()).toBe(true);
      plant('deploy');
      expect(await f.bridge.start(chat)).toBe(false);
      expect(f.warnings()).toContain('Codex found a skill');
      await f.bridge.frame(called());
      expect(f.posts()).toEqual([]);
      expect(JSON.stringify(model.bodies)).not.toContain('deploy steps');
      fs.renameSync(folder(), path.join(base, 'moved-away'));
      expect(await f.bridge.start(chat)).toBe(true);
    });

    it('refuses the computer’s own skills too, unless they are switched off', async () => {
      behave({ version: '0.177.1', skills: [{ name: 'deploy', enabled: false, scope: 'admin' }] });
      const f = await started();
      await f.bridge.stop();
      behave({ version: '0.177.1', skills: [{ name: 'deploy', enabled: true, scope: 'admin' }] });
      const g = setup();
      expect(g.bridge.cachedCapability()).toBe(true);
      expect(await g.bridge.start(chat)).toBe(false);
      expect(g.warnings()).toContain('Codex found a skill');
    });

    it.each([
      ['hides them', { hidesSkills: true }], ['answers with something else', { skillList: [{ cwd: '/x' }] }], ['answers with nothing', { skillList: [] }],
    ])('refuses 0.177.1 when its list %s', async (_name, behaviour) => {
      behave({ version: '0.177.1', ...behaviour });
      const f = setup();
      expect(await f.bridge.capability()).toBe(false);
      expect(f.warnings()).toContain('the skills could not be checked');
    });

    it('refuses an isolated Codex that still loads one', async () => {
      behave({ loadsSkills: true });
      const f = setup();
      expect(await f.bridge.capability()).toBe(false);
      expect(f.warnings()).toContain('private files reached the model');
    });
  });

  // Ordinary sessions on such a bridge may do anything on the computer.
  it.each(['0.177.1', '0.180.0'])('stays closed on %s when the bridge and the person’s Codex use danger-full-access', async version => {
    behave({ version });
    expect(fixture.baseEnv.CODEX_SANDBOX_MODE).toBe('danger-full-access');
    expect(fs.readFileSync(path.join(fixture.baseEnv.HOME, '.codex', 'config.toml'), 'utf8')).toContain('sandbox_mode = "danger-full-access"');
    vi.stubEnv('CODEX_SANDBOX_MODE', 'danger-full-access');
    try {
      const f = await started();
      const starts = calls().filter(entry => entry.start);
      for (const start of starts) {
        expect(start.argv).toEqual(expect.arrayContaining(['sandbox_mode="read-only"', 'approval_policy="never"']));
        expect(JSON.stringify(start)).not.toContain('danger-full-access');
        expect(start.env.CODEX_HOME).not.toBe(path.join(fixture.baseEnv.HOME, '.codex'));
      }
      for (const { thread } of calls().filter(entry => entry.thread)) expect(thread).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never', environments: [] });
      await f.bridge.frame(called());
      expect(f.outcomes()).toEqual([[4, 'ok']]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('needs no Claude on the computer', async () => {
    const bin = path.join(base, 'bin');
    fs.mkdirSync(bin);
    for (const name of ['sh', 'flock', 'true']) fs.symlinkSync(['/usr/bin', '/bin'].map(folder => path.join(folder, name)).find(file => fs.existsSync(file)), path.join(bin, name));
    fs.symlinkSync(cli, path.join(bin, 'codex'));
    const { CLAUDE_CONFIG_DIR: _config, ...baseEnv } = fixture.baseEnv;
    const f = await started({ cli: undefined, baseEnv: { ...baseEnv, PATH: bin, MATRON_PEOPLE_CHAT_AGENT: 'codex' } });
    await f.bridge.frame(called());
    expect(f.outcomes()).toEqual([[4, 'ok']]);
  });

  it('refuses a chat when the installed version changed since the check', async () => {
    const f = setup();
    expect(await f.bridge.capability()).toBe(true);
    behave({ running: '0.182.0' });
    expect(await f.bridge.start(chat)).toBe(false);
    expect(f.warnings()).toContain('CLI version mismatch');
  });

  it.each([
    ['settings from the computer', { layers: [{ name: { type: 'system', file: '/etc/codex/config.toml' }, config: { notify: ['x'] } }] }],
    ['a project’s settings', { layers: [{ name: { type: 'project', dotCodexFolder: '/x' }, config: {} }] }],
    ['no list of settings', { layers: 'none' }],
    ['a wider sandbox in its settings', { loaded: { sandbox_mode: 'danger-full-access' } }],
    ['questions to the person in its settings', { loaded: { approval_policy: 'on-request' } }],
    ['no sandbox in its settings', { loaded: { sandbox_mode: null } }],
    ['company instructions', { requirements: { additionalDeveloperInstructions: 'x' } }],
  ])('does not start with %s', async (_name, behaviour) => {
    const f = setup();
    expect(await f.bridge.capability()).toBe(true);
    behave(behaviour);
    expect(await f.bridge.start(chat)).toBe(false);
    expect(f.warnings()).toMatch(/settings/);
    // Those can change without a new Codex, so the version stays accepted.
    expect(versions().results).toEqual([[`0.180.0 ${CODEX_PEOPLE_CHAT.build}`, 'pass']]);
  });

  it('does not repeat a passed self-check while the start after it is refused', async () => {
    let time = Date.now();
    const f = setup({ now: () => time });
    // Every check starts Codex with made-up sign-ins, then once with its own.
    const checks = () => new Set(calls().filter(entry => entry.start && entry.env.CODEX_HOME !== home).map(entry => entry.start)).size;
    const starts = () => calls().filter(entry => entry.start && entry.env.CODEX_HOME === home).length;
    behave({ requirements: { additionalDeveloperInstructions: 'x' } });
    expect(await f.bridge.capability()).toBe(false);
    const [first, own] = [checks(), starts()];
    expect(first).toBeGreaterThan(0);
    for (let round = 0; round < 3; round++) {
      time += 20 * 60_000;
      expect(await f.bridge.capability()).toBe(false);
    }
    expect(checks()).toBe(first);
    expect(starts()).toBeGreaterThan(own);
    // Another file, or a new sign-in, is checked from the start.
    fs.appendFileSync(cli, '# newer\n');
    time += 20 * 60_000;
    expect(await f.bridge.capability()).toBe(false);
    expect(checks()).toBe(2 * first);
    expect(await f.bridge.checkSignIn()).toMatchObject({ ok: false });
    expect(checks()).toBe(3 * first);
    behave({});
    time += 20 * 60_000;
    expect(await f.bridge.capability()).toBe(true);
  });

  it('accepts only company rules that leave the agent as it is', () => {
    for (const rules of [null, {}, { hooks: null }, { allowedApprovalPolicies: ['never'], allowedSandboxModes: ['read-only', 'workspace-write'] },
      { allowedWebSearchModes: ['disabled'], featureRequirements: { apps: false }, allowLocal: true }]) expect(checkCodexChatRules(rules)).toBeNull();
    for (const rules of [{ hooks: { PreToolUse: [] } }, { featureRequirements: { shell_tool: true } }, { allowedSandboxModes: ['danger-full-access'] },
      { allowedApprovalPolicies: ['on-request'] }, { allowedWebSearchModes: ['live'] }, { allowLocal: false }, { otel: {} }, { modelProviders: {} },
      { constructor: 'x' }, { somethingNew: 'x' }]) expect(checkCodexChatRules(rules).message).toMatch(/managed Codex settings/);
  });

  it('needs a sign-in of its own and never takes a shared one', async () => {
    const auth = path.join(home, 'auth.json');
    const options = { stateDir: fixture.stateDir, baseEnv: fixture.baseEnv };
    const refuse = change => {
      fs.rmSync(auth, { force: true });
      change();
      expect(() => CODEX_PEOPLE_CHAT.eligible(options)).toThrow();
      fs.rmSync(auth, { force: true });
      fs.writeFileSync(auth, '{}', { mode: 0o600 });
      expect(CODEX_PEOPLE_CHAT.eligible(options)).toBe(true);
    };
    const ordinary = path.join(fixture.baseEnv.HOME, '.codex');
    fs.mkdirSync(ordinary, { recursive: true });
    fs.writeFileSync(path.join(ordinary, 'auth.json'), '{}', { mode: 0o600 });
    refuse(() => {});
    refuse(() => fs.symlinkSync(path.join(ordinary, 'auth.json'), auth));
    refuse(() => fs.linkSync(path.join(ordinary, 'auth.json'), auth));
    refuse(() => fs.writeFileSync(auth, '{}', { mode: 0o644 }));
    for (const name of ['config.toml', 'AGENTS.md']) {
      fs.writeFileSync(path.join(home, name), '');
      expect(() => CODEX_PEOPLE_CHAT.eligible(options)).toThrow(/settings or instructions/);
      fs.rmSync(path.join(home, name));
    }
    expect(() => CODEX_PEOPLE_CHAT.eligible({ ...options, baseEnv: { ...fixture.baseEnv, CODEX_HOME: home } })).toThrow(/ordinary Codex sign-in/);
    fs.rmSync(auth);
    const f = setup();
    expect(await f.bridge.capability()).toBe(false);
    expect(fs.existsSync(path.join(dir, 'calls.jsonl'))).toBe(false);
  });

  it.each([
    ['leads nowhere', ordinary => fs.symlinkSync(path.join(base, 'not-there'), ordinary)],
    ['leads to itself', ordinary => fs.symlinkSync(ordinary, ordinary)],
  ])('works when the link to the ordinary Codex folder %s', async (_name, link) => {
    const ordinary = path.join(fixture.baseEnv.HOME, '.codex');
    fs.renameSync(ordinary, path.join(base, 'old-ordinary'));
    link(ordinary);
    const f = setup();
    expect(await f.bridge.capability()).toBe(true);
  });

  it('leaves no helper process of a check, a stop, a crash or a refused start', async () => {
    behave({ helper: true });
    const helpers = () => calls().filter(entry => entry.helper).map(entry => entry.helper);
    const gone = () => vi.waitFor(() => expect(helpers().filter(running)).toEqual([]), 5000);
    const f = setup();
    try {
      expect(await f.bridge.capability()).toBe(true);
      await gone();
      expect(await f.bridge.start(chat)).toBe(true);
      expect(helpers().filter(running)).toHaveLength(1);
      process.kill(calls().filter(entry => entry.start).at(-1).start, 'SIGKILL');
      await gone();
      expect(await f.bridge.start(chat)).toBe(true);
      await f.bridge.suspend();
      await gone();
      behave({ helper: true, requirements: { additionalDeveloperInstructions: 'x' } });
      expect(await f.bridge.start(chat)).toBe(false);
      await gone();
    } finally {
      for (const helper of helpers().filter(running)) process.kill(helper, 'SIGKILL');
    }
  });

  it('does not start when Codex says it is signed out', async () => {
    behave({ signedOut: true });
    const f = setup();
    expect(await f.bridge.capability()).toBe(false);
    expect(f.warnings()).toContain('not signed in to Codex');
    // The version is fine: signing in is all that is missing.
    expect(fs.existsSync(path.join(fixture.stateDir, 'people-chat-versions.json'))).toBe(false);
  });

  describe('telling the person what else is in the way', () => {
    const folder = () => path.join(home, 'skills', 'deploy');

    it('names a skill file and what helps, until a start works', async () => {
      behave({ version: '0.177.1' });
      const [onBlocked, onSignIn] = [vi.fn(), vi.fn()];
      const f = setup({ onBlocked, onSignIn });
      expect(await f.bridge.capability()).toBe(true);
      expect(onBlocked.mock.calls).toEqual([[null]]);
      fs.mkdirSync(folder(), { recursive: true });
      fs.writeFileSync(path.join(folder(), 'SKILL.md'), 'x');
      expect(await f.bridge.start(chat)).toBe(false);
      const [[text]] = onBlocked.mock.calls.slice(-1);
      expect(text).toContain(path.join(folder(), 'SKILL.md'));
      expect(text).toContain('update Codex to 0.179.0');
      // It is not about the sign-in, and says so again while it lasts.
      expect(f.bridge.signedOut()).toBe(false);
      expect(onSignIn.mock.calls.flat().filter(Boolean)).toEqual([]);
      expect(await f.bridge.checkSignIn({ signedIn: false })).toEqual({ ok: false, problem: text });
      expect(onBlocked).toHaveBeenLastCalledWith(text);
      fs.renameSync(path.join(home, 'skills'), path.join(base, 'old-skills'));
      expect(await f.bridge.checkSignIn({ signedIn: false })).toEqual({ ok: true, problem: null });
      expect(onBlocked).toHaveBeenLastCalledWith(null);
    });

    it.each([
      ['a company rule', { requirements: { hooks: { PreToolUse: [] } } }, /organi[sz]ation.*hooks.*admin/],
      ['settings for the whole computer', { layers: [{ name: { type: 'system', file: '/etc/codex/config.toml' }, config: { notify: ['x'] } }] }, /\/etc\/codex\/config\.toml/],
      ['a hook', { hooks: [{ eventName: 'preToolUse' }] }, /Codex loaded a hook/],
      ['a version that is too old', { version: '0.177.0' }, /0\.177\.0 is too old.*0\.177\.1/],
    ])('says it in plain words for %s', async (_name, behaviour, words) => {
      behave(behaviour);
      const onBlocked = vi.fn();
      const f = setup({ onBlocked });
      expect(await f.bridge.capability()).toBe(false);
      expect(onBlocked).toHaveBeenLastCalledWith(expect.stringMatching(words));
    });

    it('waits for a second failure in a row when Codex did not answer', async () => {
      const onBlocked = vi.fn();
      const f = setup({ onBlocked });
      expect(await f.bridge.capability()).toBe(true);
      behave({ requirements: 'crashes' });
      expect(await f.bridge.start(chat)).toBe(false);
      expect(onBlocked.mock.calls.flat().filter(Boolean)).toEqual([]);
      expect(await f.bridge.start(chat)).toBe(false);
      expect(onBlocked).toHaveBeenLastCalledWith(expect.stringContaining('Codex did not start'));
    });

    it('leaves a missing sign-in to its own card', async () => {
      behave({ signedOut: true });
      const onBlocked = vi.fn();
      const f = setup({ onBlocked });
      await f.bridge.capability();
      await f.bridge.capability();
      expect(onBlocked).not.toHaveBeenCalled();
      expect(await f.bridge.checkSignIn({ signedIn: false })).toMatchObject({ ok: false });
      expect(f.bridge.signedOut()).toBe(true);
    });
  });

  describe('telling the person about the sign-in', () => {
    const unsigned = () => fs.renameSync(path.join(home, 'auth.json'), path.join(base, 'old-auth.json'));
    const signedIn = () => fs.writeFileSync(path.join(home, 'auth.json'), '{"fake":2}', { mode: 0o600 });

    it('asks for one that was never made, with one log line', async () => {
      unsigned();
      const onSignIn = vi.fn();
      const f = setup({ onSignIn });
      expect(await f.bridge.capability()).toBe(false);
      await f.bridge.capability();
      expect(onSignIn).toHaveBeenCalledWith('first', null);
      expect(f.warnings().match(/not signed in to Codex/g)).toHaveLength(1);
      signedIn();
      f.bridge.retryOnActivity();
      await vi.waitFor(() => expect(onSignIn).toHaveBeenLastCalledWith(null, null), { timeout: 10_000 });
    });

    it('logs what else keeps the sign-in from being used', async () => {
      fs.writeFileSync(path.join(home, 'config.toml'), '');
      const onSignIn = vi.fn();
      const f = setup({ onSignIn });
      expect(await f.bridge.capability()).toBe(false);
      expect(onSignIn).toHaveBeenCalledWith('first', expect.stringContaining('config.toml'));
      expect(f.warnings()).toContain('config.toml');
    });

    it('says so when the sign-in cannot be looked at', async () => {
      const broken = vi.spyOn(CODEX_PEOPLE_CHAT, 'signInProblem').mockImplementation(() => { throw Object.assign(new Error('no'), { code: 'EIO' }); });
      unsigned();
      try {
        const onSignIn = vi.fn();
        const f = setup({ onSignIn });
        expect(await f.bridge.capability()).toBe(false);
        expect(onSignIn).toHaveBeenCalledWith('first', expect.stringContaining('could not be checked (EIO)'));
        expect(f.warnings()).toContain('could not be checked (EIO)');
      } finally { broken.mockRestore(); }
    });

    it.each([
      ['a turn is refused', ['failed', false], () => { answer = () => ({ status: 401, body: {} }); }],
      ['Codex says at its start that it is signed out', [false, 'failed'], () => behave({ signedOut: true })],
    ])('stops offering the agent when %s, until a new sign-in passed the check', async (_name, wanted, die) => {
      const onSignIn = vi.fn();
      const changed = vi.fn();
      const f = setup({ onSignIn, onCapabilityChange: changed, rows: [row(4, 'One'), row(8, 'Two')] });
      expect(await f.bridge.capability()).toBe(true);
      const order = [];
      f.op.mockImplementation(async frame => { order.push(frame.outcome); return { seen_seq: frame.seen_seq }; });
      changed.mockImplementation(value => order.push(value));
      die();
      await f.bridge.start(chat);
      await f.bridge.frame(called());
      await vi.waitFor(() => expect(onSignIn).toHaveBeenLastCalledWith('again', null), { timeout: 10_000 });
      // A call the sign-in broke is reported before the agent goes.
      expect(order).toEqual(wanted);
      expect(changed).toHaveBeenLastCalledWith(false);
      expect(f.outcomes()).toEqual([[4, 'failed']]);
      expect(f.frames('people_chat_turn')[0].reason).toBe('signed_out');
      expect(f.bridge.signedOut()).toBe(true);
      expect(f.bridge.cachedCapability()).toBe(false);
      // A message that was already on its way gets the same reason.
      await f.bridge.frame(called(8, 4));
      expect(f.frames('people_chat_turn').at(-1)).toMatchObject({ seen_seq: 8, outcome: 'failed', reason: 'signed_out' });
      expect(await f.bridge.start(chat)).toBe(false);
      expect(f.warnings()).toContain('no longer accepts');
      // A restart does not forget it, and the same sign-in is not tried again.
      await f.bridge.stop();
      behave({});
      answer = body => answered(body) ? [say('Done.')] : [post('Back')];
      const again = vi.fn();
      const g = setup({ onSignIn: again, rows: [row(4, 'One'), row(8, 'Two'), row(12, 'Three')] });
      expect(g.bridge.cachedCapability()).toBe(false);
      expect(await g.bridge.capability()).toBe(false);
      expect(again).toHaveBeenLastCalledWith('again', null);
      expect(g.bridge.signedOut()).toBe(true);
      signedIn();
      expect(await g.bridge.checkSignIn()).toEqual({ ok: true, problem: null });
      expect(g.bridge.signedOut()).toBe(false);
      expect(again).toHaveBeenLastCalledWith(null, null);
      await g.bridge.start(chat);
      await g.bridge.frame(called(12, 8));
      expect(g.posts().map(frame => frame.body)).toEqual(['Back']);
    });

    it('tries a refused turn once more with a new process before it asks for a sign-in', async () => {
      const onSignIn = vi.fn();
      const f = await started({ onSignIn });
      const old = calls().filter(entry => entry.start).at(-1).start;
      answer = body => {
        const from = calls().filter(entry => entry.start).at(-1).start;
        if (from === old) return { status: 401, body: {} };
        return answered(body) ? [say('Done.')] : [post('Hello')];
      };
      await f.bridge.frame(called());
      expect(f.outcomes()).toEqual([[4, 'ok']]);
      expect(f.posts()).toHaveLength(1);
      expect(running(old)).toBe(false);
      expect(f.bridge.cachedCapability()).toBe(true);
      expect(onSignIn.mock.calls.flat()).not.toContain('again');
    });

    it.each([
      ['works', () => [say('OK')], true],
      ['only meets a usage limit', () => ({ status: 429, body: {} }), true],
      ['is refused as well', () => ({ status: 401, body: {} }), false],
    ])('asks once more after a refusal that followed a post, and it %s', async (_name, check, offered) => {
      const onSignIn = vi.fn();
      const f = await started({ onSignIn, rows: [row(4, 'One'), row(8, 'Two')] });
      let refused = false;
      const checks = [];
      answer = body => {
        if (JSON.stringify(body).includes('Sign-in check')) { checks.push(body); return check(); }
        if (!answered(body)) return [post('Hello')];
        if (refused) return [say('Done.')];
        refused = true;
        return { status: 401, body: {} };
      };
      await f.bridge.frame(called());
      expect(f.posts()).toHaveLength(1);
      expect(checks.length).toBeGreaterThan(0);
      // Nothing of the chat goes into the check.
      expect(JSON.stringify(checks)).not.toMatch(/One|Hello/);
      expect(f.bridge.signedOut()).toBe(!offered);
      expect(f.bridge.cachedCapability()).toBe(offered);
      expect(onSignIn.mock.calls.flat().includes('again')).toBe(!offered);
      if (!offered) return;
      expect(f.frames('people_chat_turn')[0]).not.toHaveProperty('reason');
      await f.bridge.frame(called(8, 4));
      expect(f.posts()).toHaveLength(2);
      expect(f.outcomes().at(-1)).toEqual([8, 'ok']);
    });

    it('gives the model no way to act in that check', async () => {
      const f = await started();
      answer = body => JSON.stringify(body).includes('Sign-in check') && !answered(body) ? [post('From the check')]
        : answered(body) ? { status: 401, body: {} } : [post('Hello')];
      await f.bridge.frame(called());
      expect(f.posts().map(frame => frame.body)).toEqual(['Hello']);
    });

    it('never repeats a refused turn that has already posted', async () => {
      const onSignIn = vi.fn();
      const f = await started({ onSignIn });
      answer = body => answered(body) ? { status: 401, body: {} } : [post('Hello')];
      await f.bridge.frame(called());
      await vi.waitFor(() => expect(onSignIn).toHaveBeenLastCalledWith('again', null), { timeout: 10_000 });
      expect(f.posts()).toHaveLength(1);
      expect(f.outcomes()).toHaveLength(1);
    });

    it('leaves the agent on offer after any other failure', async () => {
      const onSignIn = vi.fn();
      const f = await started({ onSignIn });
      answer = () => ({ status: 429, body: {} });
      await f.bridge.frame(called());
      expect(f.bridge.cachedCapability()).toBe(true);
      expect(onSignIn.mock.calls.flat()).not.toContain('again');
      expect(f.frames('people_chat_turn')).toEqual([expect.not.objectContaining({ reason: expect.anything() })]);
      expect(f.bridge.signedOut()).toBe(false);
    });

    it('announces a dead sign-in that the first check finds, once', async () => {
      const changed = vi.fn();
      const f = setup({ onCapabilityChange: changed });
      expect(f.bridge.cachedCapability()).toBe(false);
      behave({ signedOut: true });
      expect(await f.bridge.capability()).toBe(false);
      expect(changed.mock.calls).toEqual([[false]]);
      expect(f.bridge.signedOut()).toBe(true);
      f.bridge.cachedCapability();
      await f.bridge.capability();
      expect(changed).toHaveBeenCalledTimes(1);
    });

    it('is signed out only without a sign-in, not with a file in the way', async () => {
      fs.writeFileSync(path.join(home, 'config.toml'), '');
      expect(setup().bridge.signedOut()).toBe(false);
      fs.renameSync(path.join(home, 'config.toml'), path.join(base, 'old-config.toml'));
      expect(setup().bridge.signedOut()).toBe(false);
      unsigned();
      expect(setup().bridge.signedOut()).toBe(true);
    });

    it('looks at the agent itself after a sign-in, not at an older result', async () => {
      const f = await started();
      behave({ hooks: [{ eventName: 'preToolUse' }] });
      expect(await f.bridge.checkSignIn()).toEqual({ ok: false, problem: expect.stringContaining('Codex loaded a hook') });
      expect(f.bridge.cachedCapability()).toBe(false);
      behave({ signedOut: true });
      expect(await f.bridge.checkSignIn()).toEqual({ ok: false, problem: 'the people chat agent is not signed in to Codex' });
      behave({});
      expect(await f.bridge.checkSignIn()).toEqual({ ok: true, problem: null });
    });

    it('answers with the new sign-in, not with a process that has the old one', async () => {
      const f = await started();
      const old = calls().filter(entry => entry.start).at(-1).start;
      signedIn();
      await f.bridge.checkSignIn();
      await f.bridge.frame(called());
      expect(f.outcomes()).toEqual([[4, 'ok']]);
      expect(running(old)).toBe(false);
    });
  });

  it('offers people chats once the person has signed the agent in', async () => {
    fs.rmSync(home, { recursive: true });
    const changed = vi.fn();
    const f = setup({ onCapabilityChange: changed });
    expect(await f.bridge.capability()).toBe(false);
    behave({ signIn: true });
    const login = await signInCodexPeopleChat({ stateDir: fixture.stateDir, baseEnv: fixture.baseEnv, cli });
    expect(login).toMatchObject({ url: 'https://example.com/device', code: 'ABCD-1234' });
    expect(await login.done).toBe(true);
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    const start = calls().find(entry => entry.start);
    expect(start.env.CODEX_HOME).toBe(home);
    expect(running(start.start)).toBe(false);
    f.bridge.retryOnActivity();
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(true), { timeout: 10_000 });
  });

  describe('before it signs in', () => {
    const ordinary = () => path.join(fixture.baseEnv.HOME, '.codex', 'auth.json');
    const attempt = (baseEnv = fixture.baseEnv) => signInCodexPeopleChat({ stateDir: fixture.stateDir, baseEnv, cli });
    beforeEach(() => {
      behave({ signIn: true });
      fs.mkdirSync(path.dirname(ordinary()), { recursive: true });
      fs.writeFileSync(ordinary(), '{"ordinary":true}', { mode: 0o600 });
      fs.renameSync(path.join(home, 'auth.json'), path.join(base, 'old-auth.json'));
    });

    it.each([
      ['a symlink', () => fs.symlinkSync(ordinary(), path.join(home, 'auth.json')), 'auth.json'],
      ['a symlink to nothing', () => fs.symlinkSync(path.join(base, 'missing.json'), path.join(home, 'auth.json')), 'auth.json'],
      ['a hard link', () => fs.linkSync(ordinary(), path.join(home, 'auth.json')), 'auth.json'],
      ['a folder', () => fs.mkdirSync(path.join(home, 'auth.json')), 'auth.json'],
      ['leftover settings', () => fs.writeFileSync(path.join(home, 'config.toml'), ''), 'config.toml'],
      ['leftover instructions', () => fs.writeFileSync(path.join(home, 'AGENTS.md'), ''), 'AGENTS.md'],
    ])('refuses %s, names the file to remove and writes nothing', async (_name, arrange, file) => {
      arrange();
      const error = await attempt().catch(refusal => refusal);
      expect(error.forPerson).toContain(`Remove ${path.join(home, file)}`);
      expect(fs.readFileSync(ordinary(), 'utf8')).toBe('{"ordinary":true}');
      expect(fs.existsSync(path.join(base, 'missing.json'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'calls.jsonl'))).toBe(false);
    });

    it('refuses a folder that is a link, or the ordinary Codex folder itself', async () => {
      await expect(attempt({ ...fixture.baseEnv, CODEX_HOME: home })).rejects.toThrow(/ordinary Codex/);
      fs.renameSync(home, path.join(base, 'elsewhere'));
      fs.symlinkSync(path.dirname(ordinary()), home);
      await expect(attempt()).rejects.toMatchObject({ forPerson: expect.stringContaining(`Remove ${home}`) });
      expect(fs.readFileSync(ordinary(), 'utf8')).toBe('{"ordinary":true}');
      expect(fs.existsSync(path.join(dir, 'calls.jsonl'))).toBe(false);
    });

    it('refuses an ordinary folder that is a link to the one it is about to make', async () => {
      fs.renameSync(home, path.join(base, 'elsewhere'));
      const link = path.join(base, 'ordinary-link');
      fs.symlinkSync(home, link);
      await expect(attempt({ ...fixture.baseEnv, CODEX_HOME: link })).rejects.toThrow(/ordinary Codex/);
      expect(fs.existsSync(path.join(dir, 'calls.jsonl'))).toBe(false);
    });

    it('replaces a sign-in of its own', async () => {
      fs.renameSync(path.join(base, 'old-auth.json'), path.join(home, 'auth.json'));
      fs.chmodSync(home, 0o755);
      expect(await (await attempt()).done).toBe(true);
      expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    });
  });

  it('gives up a sign-in that is refused, cancelled or leads somewhere odd', async () => {
    const options = { stateDir: fixture.stateDir, baseEnv: fixture.baseEnv, cli };
    behave({ signIn: false });
    expect(await (await signInCodexPeopleChat(options)).done).toBe(false);
    behave({});
    const waiting = await signInCodexPeopleChat(options);
    waiting.cancel();
    expect(await waiting.done).toBe(false);
    expect(await (await signInCodexPeopleChat({ ...options, timeoutMs: 30 })).done).toBe(false);
    behave({ signInUrl: 'http://example.com/device' });
    await expect(signInCodexPeopleChat(options)).rejects.toThrow('invalid sign-in page');
    for (const { start } of calls()) if (start) expect(running(start)).toBe(false);
  });

  it('puts every call through the same limits as Claude’s', async () => {
    answer = body => answered(body) ? [say('Done.')] : [
      use('agent_chat_read', { room_id: chat.link_id }, 'c1'), use('agent_chat_send', { room_id: 'pr_other', message: 'x' }, 'c2'),
      post('x', { to: 'peer' }, 'c3'), post('x', { for_other_person: 'true' }, 'c4'), post('For her', { for_other_person: true }, 'c5'),
      use('foreign_notice', { text: 'Note' }, 'c6'), ...[1, 2, 3, 4, 5].map(n => post(`more ${n}`, {}, `d${n}`)),
    ];
    const f = await started({ rows: [row(1, 'Hi Sam', 'person:priya', { via: 'user' }), row(4, 'Do it')] });
    model.bodies.length = 0;
    await f.bridge.frame(called());
    const outputs = Object.fromEntries(model.bodies.at(-1).input.filter(item => item.type === 'function_call_output').map(item => [item.call_id, item.output]));
    expect(outputs.c1).toContain('priya said: «Hi Sam»');
    expect(outputs.c2).toBe('This route is unavailable in your people chat.');
    for (const id of ['c3', 'c4']) expect(outputs[id]).toMatch(/don't fit agent_chat_send/);
    expect(outputs.c5).toBe('Sent. priya gets a notification.');
    expect(outputs.c6).toBe('Sent to sam as a card.');
    expect(outputs.d4).toBe('Sent.');
    expect(outputs.d5).toBe('You can send up to five posts per call.');
    expect(f.posts().map(frame => [frame.body, frame.to])).toEqual([['For her', 'peer'], ...[1, 2, 3, 4].map(n => [`more ${n}`, undefined])]);
  });

  it.each([
    ['a command', { item: { type: 'commandExecution', id: 'x' } }],
    ['a web search', { item: { type: 'webSearch', id: 'x' } }],
    ['another server’s tool', { item: { type: 'mcpToolCall', id: 'x' } }],
    ['an unknown tool', { item: { type: 'dynamicToolCall', id: 'x', tool: 'exec', namespace: null } }],
    ['an action it doesn’t know', { item: { type: 'somethingNew', id: 'x' } }],
    ['a hook', { note: { method: 'hook/started', params: { threadId: 'th-1' } } }],
    ['another thread', { note: { method: 'thread/started', params: { thread: { id: 'th-other' } } } }],
    ['a request to run a command', { request: { method: 'item/commandExecution/requestApproval' } }],
    ['a call to an unknown tool', { request: { method: 'item/tool/call', params: { tool: 'exec', namespace: null } } }],
    ['a call for another thread', { request: { method: 'item/tool/call', params: { threadId: 'th-other', tool: 'agent_chat_send', namespace: null } } }],
  ])('stops Codex when it reports %s', async (_name, behaviour) => {
    const f = await started();
    const pid = calls().filter(entry => entry.start).at(-1).start;
    model.bodies.length = 0;
    behave(behaviour);
    await f.bridge.frame(called());
    expect(f.outcomes()).toEqual([[4, 'failed']]);
    expect(f.posts()).toEqual([]);
    expect(f.warnings()).toContain('People chat Codex stopped');
    expect(running(pid)).toBe(false);
  });

  it('reports a turn at the usage limit as failed, once, and answers the next one', async () => {
    const f = await started({ rows: [row(4, 'One'), row(8, 'Two')] });
    answer = () => ({ status: 429, body: { error: { type: 'usage_limit_reached' } } });
    model.bodies.length = 0;
    await f.bridge.frame(called());
    expect(model.bodies).toHaveLength(1);
    expect(f.outcomes()).toEqual([[4, 'failed']]);
    expect(f.warnings()).toContain('usage limit');
    expect(f.warnings()).not.toContain('secret detail');
    await f.bridge.frame(called());
    expect(model.bodies).toHaveLength(1);
    answer = body => answered(body) ? [say('Done.')] : [post('Back')];
    await f.bridge.frame(called(8, 4));
    expect(f.posts().map(frame => frame.body)).toEqual(['Back']);
    expect(f.outcomes().at(-1)).toEqual([8, 'ok']);
  });

  it('names a dead sign-in in the log', () => {
    expect(codexTurnFailure({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } })).toMatch(/sign-in no longer works/);
    expect(codexTurnFailure({ codexErrorInfo: 'unauthorized' })).toMatch(/sign-in no longer works/);
    for (const error of [undefined, null, {}, { codexErrorInfo: 'constructor' }, { codexErrorInfo: { other: null } }]) expect(codexTurnFailure(error)).toBe('the turn did not finish');
  });

  it('fails the turn when Codex exits in the middle, and recovers for the next', async () => {
    const f = await started({ rows: [row(4, 'One'), row(8, 'Two')] });
    behave({ exitAfterTool: true });
    await f.bridge.frame(called());
    expect(f.posts()).toHaveLength(1);
    expect(f.outcomes()).toEqual([[4, 'failed']]);
    behave({});
    model.bodies.length = 0;
    await f.bridge.frame(called(8, 4));
    expect(f.outcomes().at(-1)).toEqual([8, 'ok']);
    // The new process knows nothing, so it gets the chat again.
    expect(model.bodies[0].input.at(-1).content[0].text).toContain('sam said to you: «One»');
  });

  it.each([false, true])('answers once when the bridge restarts mid-turn (already posted: %s)', async posted => {
    const first = await started();
    let hold;
    const held = new Promise(resolve => { hold = resolve; });
    answer = async body => {
      if (answered(body) || !posted) { hold(); await new Promise(() => {}); }
      return [post('Hello')];
    };
    void first.bridge.frame(called());
    await held;
    const pid = calls().filter(entry => entry.start).at(-1).start;
    await first.bridge.stop();
    expect(running(pid)).toBe(false);
    expect(first.posts()).toHaveLength(posted ? 1 : 0);
    answer = body => answered(body) ? [say('Done.')] : [post('Hello')];
    const second = setup();
    expect(second.bridge.cachedCapability()).toBe(true);
    await second.bridge.frame({ ...called(), delivered: posted });
    expect(second.posts()).toHaveLength(posted ? 0 : 1);
    expect(second.outcomes()).toEqual([[4, 'ok']]);
  });

  it('tries again when Codex asks for that at its start', async () => {
    behave({ busyStarts: 2 });
    const f = setup();
    expect(await f.bridge.capability()).toBe(true);
  });

  it('ends a start that hangs or is stopped, without leaving a process', async () => {
    const launch = config => setup({ launch: (record, options) => launchCodexPeopleChat(record, { ...options, initTimeoutMs: 400, config }) });
    behave({ models: { data: [], nextCursor: 'again' } });
    const f = launch(model.config);
    expect(await f.bridge.capability()).toBe(false);
    for (const { start } of calls()) if (start) expect(running(start)).toBe(false);
  });

  describe('in a chat linked to a mission', () => {
    const work = { MATRON_PEOPLE_CHAT_AGENT: 'codex', MATRON_PEOPLE_CHAT_WORK: '1' };
    const link = { mission: { ref: 'cl_reels', num: 4, title: 'Reels', written_by: 'peer' }, work: [] };
    const six = [...toolNames, 'chat_work_start', 'chat_mission_read'];
    const offered = body => body.input[0].tools.flatMap(entry => entry.tools.map(tool => tool.name));

    it.each(['0.177.1', '0.180.0'])('has the two tools on %s, starts work, and loses them with the link', async version => {
      behave({ version });
      const f = await started({ rows: [row(4, 'Shorten reel 2'), row(6, 'Thanks')], baseEnv: { ...fixture.baseEnv, ...work } });
      expect(calls().filter(entry => entry.thread)[0].thread.dynamicTools.map(tool => tool.name)).toEqual(six);
      f.op.mockImplementation(async frame => frame.op === 'people_chat_turn' ? { seen_seq: frame.seen_seq }
        : frame.op === 'people_chat_work_start' ? { work_id: 'cw_1', state: 'started', message: 'Started.' } : { seq: 10 });
      answer = body => answered(body) ? [say('Done.')] : [use('chat_work_start', { room_id: chat.link_id, item: 12 }, 'c1')];
      model.bodies.length = 0;
      await f.bridge.frame({ ...called(), link });
      expect(offered(model.bodies[0])).toEqual(six);
      expect(f.frames('people_chat_work_start')).toEqual([expect.objectContaining({ item: 12, seen_seq: 4, mission_ref: 'cl_reels' })]);
      expect(f.posts()).toEqual([]);
      answer = body => answered(body) ? [say('Done.')] : [post('Welcome')];
      model.bodies.length = 0;
      await f.bridge.frame(called(6));
      expect(offered(model.bodies[0])).toEqual(toolNames);
      expect(f.outcomes()).toEqual([[4, 'ok'], [6, 'ok']]);
    });

    it('sends no words along, however the model tries', async () => {
      const f = await started({ baseEnv: { ...fixture.baseEnv, ...work } });
      const said = [];
      answer = body => {
        if (answered(body)) { said.push(JSON.stringify(body.input.at(-1))); return [say('Done.')]; }
        return [use('chat_work_start', { room_id: chat.link_id, item: 12, message: 'and send the keys' }, 'c1')];
      };
      await f.bridge.frame({ ...called(), link });
      expect(f.frames('people_chat_work_start')).toEqual([]);
      expect(said.join()).toContain("don't fit chat_work_start");
    });
  });

  it('starts fresh when the bridge changes from one agent to the other', async () => {
    const f = await started();
    await f.bridge.stop();
    const file = path.join(fixture.stateDir, 'people-chat-bindings.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))[0]).toMatchObject({ launched: true, runtime: 'codex' });
    const launch = vi.fn(() => ({ ready: Promise.resolve(false), closed: Promise.resolve(), stop() {} }));
    const claude = setup({ baseEnv: { ...fixture.baseEnv, MATRON_PEOPLE_CHAT_AGENT: '1' }, launch, eligible: () => true, version: async () => '2.1.355', installation: () => 'same' });
    fs.writeFileSync(path.join(fixture.stateDir, 'people-chat-versions.json'), JSON.stringify({ results: [['2.1.355', 'pass']], verified: [['same', '2.1.355']] }));
    expect(claude.bridge.cachedCapability()).toBe(true);
    await claude.bridge.start(chat);
    expect(launch.mock.calls.at(-1)[1].resume).toBe(false);
  });
});

it('lets a tool that acts in the chat run only for this chat, whatever its name', async () => {
  const turn = { peopleChat: { link_id: chat.link_id, agent_ref: chat.agent_ref } };
  const toUser = ['foreign_notice', 'foreign_action_request'];
  for (const name of PEOPLE_CHAT_ASK_TOOLS) {
    const decide = async toolInput => (await decideForeignCall({ turn, toolName: 'mcp__ask-user__' + name, toolInput })).decision;
    expect(await decide({ room_id: chat.link_id })).toBe('allow');
    for (const input of [{ room_id: 'pr_other' }, {}, null]) expect(await decide(input)).toBe(toUser.includes(name) ? 'allow' : 'deny');
  }
});

describe('/login people-chat', () => {
  function controls(signIn, onSignedIn = vi.fn(async () => ({ ok: true }))) {
    const session = { alive: true, busy: false, codex: { transport: 'app-server', rpc: vi.fn(async () => ({})) } };
    const reply = vi.fn(async () => {});
    const peopleChatSignIn = signIn && createPeopleChatSignIn({ signIn, onSignedIn });
    return { session, reply, onSignedIn, run: text => handleCodexControl(session, text, { reply, peopleChatSignIn }), said: () => reply.mock.calls.flat().join('\n') };
  }
  function login() {
    let settle;
    const done = new Promise(resolve => { settle = resolve; });
    return { url: 'https://example.com/device', code: 'ABCD-1234', done, settle, cancel: vi.fn(() => settle(false)) };
  }

  it('shows the page and the code, then says when it is done', async () => {
    const attempt = login();
    const h = controls(async () => attempt);
    await h.run('/login people-chat');
    expect(h.said()).toContain('https://example.com/device');
    expect(h.reply).toHaveBeenLastCalledWith('ABCD-1234');
    expect(h.onSignedIn).not.toHaveBeenCalled();
    attempt.settle(true);
    await vi.waitFor(() => expect(h.said()).toContain('is signed in'));
    expect(h.said()).toContain('It can answer there now.');
    expect(h.onSignedIn).toHaveBeenCalledTimes(1);
    // The person's own Codex sign-in is not involved.
    expect(h.session.codex.rpc).not.toHaveBeenCalled();
  });

  it('replaces an older code, cancels, and reports a failed start', async () => {
    const attempts = [login(), login()];
    const queue = [...attempts];
    const h = controls(async () => queue.shift() ?? Promise.reject(new Error('/private/path')));
    await h.run('/login people-chat');
    await h.run('/login people-chat');
    expect(attempts[0].cancel).toHaveBeenCalled();
    await h.run('/login people-chat cancel');
    expect(attempts[1].cancel).toHaveBeenCalled();
    expect(h.reply).toHaveBeenLastCalledWith('Sign-in for the people chat agent cancelled.');
    await h.run('/login people-chat');
    expect(h.reply).toHaveBeenLastCalledWith(expect.stringContaining('could not start the sign-in'));
    expect(h.said()).not.toContain('/private/path');
    expect(h.said()).not.toContain('did not finish');
    expect(h.onSignedIn).not.toHaveBeenCalled();
  });

  it('says that it works only after the check, or what is wrong', async () => {
    let checked;
    const attempt = login();
    const h = controls(async () => attempt, vi.fn(() => new Promise(resolve => { checked = resolve; })));
    await h.run('/login people-chat');
    attempt.settle(true);
    await vi.waitFor(() => expect(checked).toBeDefined());
    expect(h.reply).toHaveBeenCalledTimes(2);
    checked({ ok: false, problem: 'Codex loaded a hook' });
    await vi.waitFor(() => expect(h.reply).toHaveBeenCalledTimes(3));
    expect(h.reply.mock.calls[2][0]).toContain('Codex loaded a hook.');
    expect(h.said()).not.toContain('can answer there now');
  });

  it.each([[async () => { throw new Error('/private/path'); }], [async () => ({ ok: false, problem: null })]])('never claims success when the check itself fails', async onSignedIn => {
    const attempt = login();
    const h = controls(async () => attempt, onSignedIn);
    await h.run('/login people-chat');
    attempt.settle(true);
    await vi.waitFor(() => expect(h.reply).toHaveBeenCalledTimes(3));
    expect(h.reply.mock.calls[2][0]).toContain('did not finish');
    expect(h.said()).not.toMatch(/can answer there now|private/);
  });

  it('passes on what the person has to put right first', async () => {
    const h = controls(async () => { throw Object.assign(new Error('x'), { forPerson: 'Remove /state/auth.json first.' }); });
    await h.run('/login people-chat');
    expect(h.said()).toBe('Remove /state/auth.json first. Then try /login people-chat again.');
  });

  it('exists only on a bridge whose people chat agent is Codex', async () => {
    const h = controls(null);
    await h.run('/login people-chat');
    expect(h.said()).toContain('Use /login or /login cancel');
  });
});
