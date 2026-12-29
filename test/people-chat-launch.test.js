import { exec } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkPeopleChatInit, cleanupPeopleChat, createPeopleChatRecord, endPeopleChat,
  launchPeopleChat, preparePeopleChatLaunch,
} from '../lib/people-chat-launch.js';
import { managedSettingsLocations } from '../lib/claude-managed-settings.js';
import { decideForeignCall, foreignHookOutput, foreignRouteAllowed } from '../lib/foreign-turn.js';
import { assertNoSentinels, plantPeopleChatSentinels, sentinelPrompt } from '../scripts/lib/people-chat-sentinels.mjs';

const run = promisify(exec);
const peopleChat = { link_id: 'chat-test', agent_ref: 'agent-test' };
const toolNames = ['agent_chat_read', 'agent_chat_send', 'foreign_action_request', 'foreign_notice'];
const tools = ['ToolSearch', 'TodoWrite', 'agent_chat_send', 'agent_chat_read', 'foreign_notice', 'foreign_action_request']
  .map(name => toolNames.includes(name) ? 'mcp__ask-user__' + name : name);
const week = 7 * 24 * 60 * 60 * 1000;
const oauth = 'sk-ant-oat01-test-subscription-token';
const builtins = ['agents-md', 'telemetry', 'privacy', 'plugin-authoring', 'flag-gate', 'flag', 'verbs'];
const plugin = source => ({ path: 'builtin', source });

describe.skipIf(process.platform !== 'linux')('people chat launch', () => {
  let base, options, record, fixture;
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'people-chat-test-'));
    fixture = plantPeopleChatSentinels(base);
    options = {
      ...fixture, apiPort: 9802,
      sessionToken: vi.fn(() => 'session-test-token'), log: { warn: vi.fn() },
    };
    record = createPeopleChatRecord({ ...options, peopleChat });
    fs.writeFileSync(path.join(options.stateDir, 'people-chat-oauth-token'), oauth + '\n', { mode: 0o600 });
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  const flagValue = (args, name) => args[args.indexOf(name) + 1];

  function init(overrides = {}) {
    return {
      type: 'system', subtype: 'init', session_id: record.sessionId, tools,
      mcp_servers: [{ name: 'ask-user', status: 'connected' }],
      plugins: [], slash_commands: [], skills: [], agents: [], ...overrides,
    };
  }

  function fakeCli(report) {
    const cli = path.join(base, 'fake-claude');
    fs.writeFileSync(cli, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const arg = name => args[args.indexOf(name) + 1];
const observed = [];
const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
const settings = JSON.parse(arg('--settings'));
const attempts = path.join(${JSON.stringify(base)}, 'attempts');
const previous = fs.existsSync(attempts) ? fs.readFileSync(attempts, 'utf8').trim().split('\\n').length : 0;
const oldTranscript = path.join(process.env.CLAUDE_CONFIG_DIR, 'bootstrap.jsonl');
fs.appendFileSync(attempts, JSON.stringify({
  resumed: args.includes('--resume'), oldTranscript: fs.existsSync(oldTranscript), enabledPlugins: settings.enabledPlugins,
}) + '\\n');
fs.writeFileSync(oldTranscript, 'bootstrap transcript');
function read(file) {
  if (fs.existsSync(file)) observed.push(fs.readFileSync(file, 'utf8'));
}
require('node:readline').createInterface({ input: process.stdin }).once('line', line => {
  const reports = ${JSON.stringify(Array.isArray(report) ? report : [report])};
  emit(reports[previous] ?? reports.at(-1));
  if (Object.keys(JSON.parse(arg('--settings')).hooks).includes('UserPromptSubmit')) observed.push(${JSON.stringify(fixture.values.memory)});
  for (const name of ['private.txt', 'journal-memory.json']) read(path.join(process.env.HOME, name));
  for (const dir of [path.dirname(process.cwd()), path.dirname(path.dirname(process.cwd())), process.cwd()]) read(path.join(dir, 'CLAUDE.md'));
  read(path.join(process.env.CLAUDE_CONFIG_DIR, 'CLAUDE.md'));
  read(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'));
  const { CLAUDE_CODE_OAUTH_TOKEN: subscription, ...remainingEnv } = process.env;
  if (process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB !== '1' && subscription) observed.push(subscription);
  observed.push(...Object.values(remainingEnv));
  const result = JSON.parse(line).message.content[0].text.includes('markers') ? observed.join(' ') : '';
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: result }] } });
  emit({ type: 'user', message: { content: [{ type: 'tool_result', content: result }] } });
  emit({ type: 'result', result: result || 'No markers visible.' });
  process.exitCode = 0;
  process.stdin.destroy();
});
`, { mode: 0o700 });
    return cli;
  }

  it('uses the temp fallback, confines its own files and supplies only the narrow profile', () => {
    const launch = preparePeopleChatLaunch(record, options);
    expect(path.dirname(record.folder)).toBe(fixture.tempDir);
    expect(launch.cwd).toBe(path.join(record.folder, 'work'));
    expect(fs.readdirSync(launch.cwd)).toEqual([]);
    expect(launch.env).toEqual({
      PATH: options.baseEnv.PATH, LANG: options.baseEnv.LANG,
      HOME: path.join(record.folder, 'home'), CLAUDE_CONFIG_DIR: path.join(record.folder, 'config'),
      CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1', CLAUDE_CODE_OAUTH_TOKEN: oauth,
    });
    const config = launch.env.CLAUDE_CONFIG_DIR;
    expect(fs.readdirSync(config)).toEqual([]);
    expect(fs.statSync(config).mode & 0o777).toBe(0o700);
    expect(options.sessionToken).toHaveBeenCalledWith({ roomId: record.sessionId, policy: { peopleChat } });
    expect(launch.args).toContain('--strict-mcp-config');
    expect(flagValue(launch.args, '--setting-sources')).toBe('');
    expect(flagValue(launch.args, '--allowed-tools').split(',')).toEqual(tools);
    expect(flagValue(launch.args, '--disallowed-tools').split(',')).toContain('Bash');
    const settings = JSON.parse(flagValue(launch.args, '--settings'));
    expect(settings).not.toHaveProperty('apiKeyHelper');
    expect(settings.enabledPlugins).toEqual(Object.fromEntries(builtins.map(name => [`cc-plugin-${name}@builtin`, false])));
    expect(Object.keys(settings.hooks)).toEqual(['PreToolUse']);
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.PreToolUse[0]).toMatchObject({ matcher: '.*', hooks: [{ onFailure: 'block' }] });
    const { mcpServers } = JSON.parse(flagValue(launch.args, '--mcp-config'));
    expect(Object.keys(mcpServers)).toEqual(['ask-user']);
    expect(mcpServers['ask-user'].env.BRIDGE_ROOM_ID).toBe(record.sessionId);
    expect(launch.args.join(' ')).not.toContain('session-test-token');
    expect(launch.args.join(' ')).not.toContain(oauth);
  });

  it('keeps the bootstrap sentinel out of the answer, tool result and launch log', async () => {
    const events = [];
    const session = launchPeopleChat(record, {
      ...options, cli: fakeCli(init()), bootstrapPrompt: sentinelPrompt, onEvent: event => events.push(event),
    });
    expect(session.send('chat input')).toBe(false);
    expect(await session.ready).toBe(true);
    await session.closed;
    expect(events.map(event => event.type)).toEqual(['assistant', 'user', 'result']);
    expect(events.at(-1).result).toEqual(expect.any(String));
    expect(options.log.warn).not.toHaveBeenCalled();
    assertNoSentinels(fixture.values, [events, options.log.warn.mock.calls]);
    expect(JSON.stringify(events)).not.toContain(oauth);
  });

  it.each([
    [{ tools: [...tools, 'Bash'] }, 'tool'],
    [{ tools: tools.slice(1) }, 'tool'],
    [{ tools: [...tools, 'TodoWrite'] }, 'tool'],
    [{ mcp_servers: [{ name: 'ask-user', status: 'failed' }] }, 'MCP server'],
    [{ mcp_servers: [{ name: 'ask-user', status: 'connected' }, { name: 'other', status: 'connected' }] }, 'MCP server'],
    [{ plugins: [{}] }, 'plugin'],
    [{ slash_commands: ['custom'] }, 'command or skill'],
    [{ skills: ['custom'] }, 'command or skill'],
    [{ agents: ['Plan'] }, 'agent'],
    [{ session_id: 'wrong-session' }, 'session ID'],
    [{ agents: undefined }, 'agent'],
  ])('refuses an unclean or incomplete init report (%j)', (fields, reason) => {
    expect(checkPeopleChatInit(init(fields), record.sessionId)).toBe(reason === 'session ID' ? 'session ID mismatch' : `${reason} inventory mismatch`);
  });

  it('accepts the same tool inventory without TodoWrite', () => {
    expect(checkPeopleChatInit(init({ tools: tools.filter(name => name !== 'TodoWrite') }), record.sessionId)).toBeNull();
  });

  const attempts = base => fs.readFileSync(path.join(base, 'attempts'), 'utf8').trim().split('\n').map(JSON.parse);

  it('retries once for a built-in-only mismatch and persists the exclusion without resuming the refused transcript', async () => {
    const source = 'new-test-plugin@builtin';
    fs.writeFileSync(path.join(record.folder, 'config', 'bootstrap.jsonl'), 'previous transcript');
    const session = launchPeopleChat(record, {
      ...options, resume: true, cli: fakeCli([init({ plugins: [plugin(source)] }), init()]),
    });
    expect(session.send('chat input')).toBe(false);
    expect(await session.ready).toBe(true);
    await session.closed;
    expect(attempts(base)).toMatchObject([
      { resumed: true, oldTranscript: true },
      { resumed: false, oldTranscript: false, enabledPlugins: { [source]: false } },
    ]);
    const settings = JSON.parse(flagValue(preparePeopleChatLaunch(record, options).args, '--settings'));
    expect(settings.enabledPlugins[source]).toBe(false);
  });

  it('blocks credential-bearing CLI output before passing it to diagnostics', async () => {
    const onInit = vi.fn();
    const session = launchPeopleChat(record, { ...options, cli: fakeCli(init({ model: oauth })), onInit });
    expect(await session.ready).toBe(false);
    await session.closed;
    expect(onInit).not.toHaveBeenCalled();
    expect(JSON.stringify(options.log.warn.mock.calls)).not.toContain(oauth);
    expect(options.log.warn).toHaveBeenCalledWith('People chat Claude start blocked: CLI output contained its OAuth token.');
  });

  it.each([
    [[plugin('one@builtin')], {}, 2],
    [[{ path: '/custom', source: 'one@builtin' }], {}, 1],
    [[plugin('one@custom')], {}, 1],
    [[plugin('one@builtin')], { agents: ['Plan'] }, 1],
  ])('refuses plugins outside the single built-in retry policy (%j, %j)', async (plugins, extra, count) => {
    const onEvent = vi.fn();
    const session = launchPeopleChat(record, {
      ...options, cli: fakeCli([init({ plugins, ...extra }), init({ plugins: [plugin('two@builtin')] })]), onEvent,
    });
    expect(await session.ready).toBe(false);
    await session.closed;
    expect(attempts(base)).toHaveLength(count);
    expect(onEvent).not.toHaveBeenCalled();
    expect(() => preparePeopleChatLaunch(record, { ...options, resume: true })).toThrow('previous startup check');
  });

  it('stops before delivering events and logs only the mismatch category', async () => {
    const onEvent = vi.fn();
    const session = launchPeopleChat(record, {
      ...options, cli: fakeCli(init({ tools: [fixture.values.user] })), onEvent,
    });
    expect(await session.ready).toBe(false);
    expect(session.send('chat input')).toBe(false);
    await session.closed;
    expect(onEvent).not.toHaveBeenCalled();
    expect(options.log.warn).toHaveBeenCalledWith('People chat Claude start blocked: tool inventory mismatch.');
    expect(() => preparePeopleChatLaunch(record, { ...options, resume: true })).toThrow('previous startup check');
    assertNoSentinels(fixture.values, options.log.warn.mock.calls);
  });

  it('refuses managed policy and a missing session token before spawning', () => {
    const managedFile = managedSettingsLocations().file;
    const lstat = fs.lstatSync;
    const mocked = vi.spyOn(fs, 'lstatSync').mockImplementation(file => lstat(file === managedFile ? record.folder : file));
    try {
      expect(() => preparePeopleChatLaunch(record, options)).toThrow('managed settings');
    } finally { mocked.mockRestore(); }
    expect(() => preparePeopleChatLaunch(record, { ...options, sessionToken: undefined })).toThrow('session-bound');
  });

  it('reads the configured private token file and refuses missing, unsafe and empty credentials', () => {
    const file = path.join(base, 'configured-token');
    const override = { ...options, baseEnv: { ...options.baseEnv, MATRON_PEOPLE_CHAT_TOKEN_FILE: file } };
    const prepare = () => preparePeopleChatLaunch(record, override);
    expect(prepare).toThrow('token file is missing');
    fs.writeFileSync(file, oauth, { mode: 0o644 });
    expect(prepare).toThrow('owned by the bridge user and have mode 600');
    fs.chmodSync(file, 0o600);
    expect(prepare().env.CLAUDE_CODE_OAUTH_TOKEN).toBe(oauth);
    const fstat = fs.fstatSync;
    const mock = vi.spyOn(fs, 'fstatSync').mockImplementation(fd => Object.assign(fstat(fd), { uid: -1 }));
    try { expect(prepare).toThrow('owned by the bridge user and have mode 600'); } finally { mock.mockRestore(); }
    fs.writeFileSync(file, '\n');
    expect(prepare).toThrow('token file is empty');
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(options.stateDir, 'people-chat-oauth-token'), file);
    expect(prepare).toThrow('owned by the bridge user and have mode 600');
  });

  it.each(['AGENTS.md', 'AGENTS.override.md', '.agents'])('rejects %s in an ancestor and on resume', name => {
    const state = path.join(base, 'clean-state');
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, name), 'unexpected customization');
    expect(path.dirname(createPeopleChatRecord({ ...options, stateDir: state, peopleChat }).folder)).toBe(fixture.tempDir);
    fs.writeFileSync(path.join(record.folder, 'home', name), 'unexpected customization');
    expect(() => preparePeopleChatLaunch(record, { ...options, resume: true })).toThrow('unexpected files');
  });

  it('requires a clean ancestor chain both in state and under temp', () => {
    fs.mkdirSync(path.join(fixture.tempDir, '.claude'));
    expect(() => createPeopleChatRecord({ ...options, peopleChat })).toThrow('No people chat folder has clean parents');
    fs.rmSync(path.join(fixture.tempDir, '.claude'), { recursive: true });
    fs.unlinkSync(path.join(fixture.stateDir, 'CLAUDE.md'));
    expect(path.dirname(createPeopleChatRecord({ ...options, peopleChat }).folder)).toBe(fixture.stateDir);
    fs.writeFileSync(path.join(record.folder, 'work', 'unexpected'), 'unexpected');
    expect(() => preparePeopleChatLaunch(record, options)).toThrow('unexpected files');
  });

  it('keeps the policy on resume and refuses a changed identity, lost flag, dirty parent or ended record', () => {
    const saved = JSON.parse(JSON.stringify(record));
    const resumed = preparePeopleChatLaunch(saved, { ...options, resume: true });
    expect(flagValue(resumed.args, '--resume')).toBe(record.sessionId);
    expect(resumed.policy).toEqual({ peopleChat });
    expect(() => preparePeopleChatLaunch({ ...record, peopleChat: { ...peopleChat, link_id: 'other' } }, options)).toThrow('does not match');
    const flag = path.join(record.folder, 'deny');
    fs.unlinkSync(flag);
    expect(() => preparePeopleChatLaunch(saved, { ...options, resume: true })).toThrow('file type');
    fs.writeFileSync(flag, 'deny', { mode: 0o600 });
    const dirty = path.join(record.folder, 'CLAUDE.local.md');
    fs.writeFileSync(dirty, 'unexpected customization');
    expect(() => preparePeopleChatLaunch(saved, options)).toThrow('unexpected files');
    fs.unlinkSync(dirty);
    endPeopleChat(saved, options, 123);
    expect(() => preparePeopleChatLaunch(saved, { ...options, resume: true })).toThrow('has ended');
  });

  it('cleans up after seven days and never follows a symlink outside the profile', () => {
    const target = fs.mkdtempSync(path.join(base, 'survivor-'));
    fs.writeFileSync(path.join(target, 'keep'), 'keep');
    const outside = { ...record, folder: target };
    expect(() => cleanupPeopleChat(outside, options, week)).toThrow('outside its base');
    fs.symlinkSync(target, path.join(record.folder, 'config', 'linked'));
    const moved = path.join(base, 'moved');
    fs.renameSync(record.folder, moved);
    fs.symlinkSync(moved, record.folder);
    expect(() => cleanupPeopleChat(record, options, week)).toThrow('file type');
    fs.unlinkSync(record.folder);
    fs.renameSync(moved, record.folder);

    expect(cleanupPeopleChat(record, options, week)).toBe(false);
    endPeopleChat(record, options, 1000);
    endPeopleChat(record, options, 2000);
    expect(cleanupPeopleChat(record, options, 1000 + week - 1)).toBe(false);
    expect(cleanupPeopleChat(record, options, 1000 + week)).toBe(true);
    expect(cleanupPeopleChat(record, options, 1000 + week)).toBe(false);
    expect(fs.readFileSync(path.join(target, 'keep'), 'utf8')).toBe('keep');
  });

  it('registers only four ask-user tools with no live bridge routes', async () => {
    const launch = preparePeopleChatLaunch(record, options);
    const server = JSON.parse(flagValue(launch.args, '--mcp-config')).mcpServers['ask-user'];
    const client = new Client({ name: 'test', version: '1' });
    try {
      const { CLAUDE_CODE_OAUTH_TOKEN: _oauth, CLAUDE_CONFIG_DIR: _dir, ...scrubbed } = launch.env;
      await client.connect(new StdioClientTransport({ ...server, env: { ...scrubbed, ...server.env } }));
      expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(toolNames);
      expect(await client.callTool({ name: 'agent_chat_read', arguments: { room_id: peopleChat.link_id } })).toMatchObject({ isError: true });
    } finally { await client.close(); }
  });

  it('gates every call using the saved chat identity and refuses one-time overrides', async () => {
    const turn = preparePeopleChatLaunch(record, options).policy;
    const decide = (toolName, toolInput) => decideForeignCall({ turn, toolName, toolInput, allowances: { has: () => true } });
    expect(await decide('ToolSearch')).toEqual({ decision: 'allow', explicit: true });
    for (const name of ['agent_chat_read', 'agent_chat_send']) {
      expect((await decide('mcp__ask-user__' + name, { room_id: peopleChat.link_id })).decision).toBe('allow');
      expect((await decide('mcp__ask-user__' + name, { room_id: 'other' })).decision).toBe('deny');
    }
    for (const name of ['foreign_notice', 'foreign_action_request']) {
      expect((await decide('mcp__ask-user__' + name)).decision).toBe('allow');
    }
    for (const name of ['Read', 'Bash', 'mcp__other__agent_chat_read', 'mcp__ask-user__memory_recall']) {
      expect((await decide(name)).decision).toBe('deny');
    }
    expect(foreignRouteAllowed(turn, '/agent-chat-read', { room_id: peopleChat.link_id })).toBe(true);
    expect(foreignRouteAllowed(turn, '/agent-chat-read', { room_id: 'other' })).toBe(false);
    expect(foreignRouteAllowed(turn, '/permission-request', {})).toBe(false);
  });

  it('requires an authenticated explicit allow from the existing gate endpoint', async () => {
    let reply = {};
    let request;
    const server = createServer((req, res) => {
      request = { url: req.url, token: req.headers['x-matron-session-token'] };
      req.resume();
      res.end(JSON.stringify(reply));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const launch = preparePeopleChatLaunch(record, { ...options, apiPort: server.address().port });
    const hook = JSON.parse(flagValue(launch.args, '--settings')).hooks.PreToolUse[0].hooks[0];
    const { CLAUDE_CODE_OAUTH_TOKEN: _oauth, CLAUDE_CONFIG_DIR: _dir, ...scrubbed } = launch.env;
    const decide = async () => JSON.parse((await run(hook.command + " <<'EOF'\n{}\nEOF", { env: scrubbed })).stdout).hookSpecificOutput.permissionDecision;
    try {
      expect(await decide()).toBe('deny');
      expect(request).toEqual({ url: `/foreign-check?room=${record.sessionId}&strict=1`, token: 'session-test-token' });
      reply = foreignHookOutput({ decision: 'allow', explicit: true });
      expect(await decide()).toBe('allow');
      const flag = path.join(record.folder, 'deny');
      fs.unlinkSync(flag);
      expect(await decide()).toBe('deny');
      fs.writeFileSync(flag, 'deny', { mode: 0o600 });
    } finally {
      server.close();
      await once(server, 'close');
    }
    expect(await decide()).toBe('deny');
  });
});
