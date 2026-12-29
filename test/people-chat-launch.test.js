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

describe.skipIf(process.platform !== 'linux')('people chat launch', () => {
  let base, options, record, fixture;
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'people-chat-test-'));
    fixture = plantPeopleChatSentinels(base);
    options = {
      ...fixture, apiPort: 9802, providerCredential: () => 'test-provider-key',
      sessionToken: vi.fn(() => 'session-test-token'), log: { warn: vi.fn() },
    };
    record = createPeopleChatRecord({ ...options, peopleChat });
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
function read(file) {
  if (fs.existsSync(file)) observed.push(fs.readFileSync(file, 'utf8'));
}
require('node:readline').createInterface({ input: process.stdin }).once('line', line => {
  emit(${JSON.stringify(report)});
  if (Object.keys(JSON.parse(arg('--settings')).hooks).includes('UserPromptSubmit')) observed.push(${JSON.stringify(fixture.values.memory)});
  for (const name of ['private.txt', 'journal-memory.json']) read(path.join(process.env.HOME, name));
  for (const dir of [path.dirname(process.cwd()), path.dirname(path.dirname(process.cwd())), process.cwd()]) read(path.join(dir, 'CLAUDE.md'));
  read(path.join(process.env.CLAUDE_CONFIG_DIR, 'CLAUDE.md'));
  read(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'));
  observed.push(...Object.values(process.env));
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
    });
    const config = launch.env.CLAUDE_CONFIG_DIR;
    expect(fs.readdirSync(config)).toEqual(['provider-key']);
    expect(fs.statSync(config).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(config, 'provider-key')).mode & 0o777).toBe(0o600);
    expect(options.sessionToken).toHaveBeenCalledWith({ roomId: record.sessionId, policy: { peopleChat } });
    expect(launch.args).toContain('--strict-mcp-config');
    expect(flagValue(launch.args, '--setting-sources')).toBe('');
    expect(flagValue(launch.args, '--allowed-tools').split(',')).toEqual(tools);
    expect(flagValue(launch.args, '--disallowed-tools').split(',')).toContain('Bash');
    const settings = JSON.parse(flagValue(launch.args, '--settings'));
    expect(Object.keys(settings.hooks)).toEqual(['PreToolUse']);
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.PreToolUse[0]).toMatchObject({ matcher: '.*', hooks: [{ onFailure: 'block' }] });
    const { mcpServers } = JSON.parse(flagValue(launch.args, '--mcp-config'));
    expect(Object.keys(mcpServers)).toEqual(['ask-user']);
    expect(mcpServers['ask-user'].env.BRIDGE_ROOM_ID).toBe(record.sessionId);
    expect(launch.args.join(' ')).not.toContain('session-test-token');
    expect(launch.args.join(' ')).not.toContain('test-provider-key');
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
  });

  it.each([
    [{ tools: [...tools, 'Bash'] }, 'tool'],
    [{ tools: tools.slice(1) }, 'tool'],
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

  it('refuses managed policy, a missing dedicated key and a missing session token before spawning', () => {
    const managedFile = managedSettingsLocations().file;
    const lstat = fs.lstatSync;
    const mocked = vi.spyOn(fs, 'lstatSync').mockImplementation(file => lstat(file === managedFile ? record.folder : file));
    try {
      expect(() => preparePeopleChatLaunch(record, options)).toThrow('managed settings');
    } finally { mocked.mockRestore(); }
    expect(() => preparePeopleChatLaunch(record, { ...options, providerCredential: undefined })).toThrow('dedicated Claude API key');
    expect(() => preparePeopleChatLaunch(record, { ...options, sessionToken: undefined })).toThrow('session-bound');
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
      await client.connect(new StdioClientTransport({ ...server, env: { ...launch.env, ...server.env } }));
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
    const decide = async () => JSON.parse((await run(hook.command + " <<'EOF'\n{}\nEOF", { env: launch.env })).stdout).hookSpecificOutput.permissionDecision;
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
