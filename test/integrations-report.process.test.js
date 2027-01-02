import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { decodeGatePolicy } from '../lib/claudeai-connectors.js';
import { startBridge } from './helpers/bridge-process.js';

// The real entry point with a stub Claude: the report has to survive the whole
// path from the session's init event to the socket.
const localMcpConfig = { connectors: { Gmail: { allow: ['get_message'] } } };
const claudeServers = [
  { name: 'claude.ai Gmail', status: 'connected' },
  { name: 'claude.ai Reference', status: 'needs-auth' },
];
const reports = (bridge) => bridge.frames.filter((frame) => frame.op === 'integrations_report');
const gmail = (report) => report?.services.find((row) => row.id === 'gmail');

// The connector gate in a chat's settings as one argv. Claude Code gets a shell
// command, and on Windows a program with its arguments (lib/hook-command.js).
function gateOf(settings) {
  const hook = settings.hooks.PreToolUse.flatMap(({ hooks }) => hooks)
    .find(({ command, args = [] }) => [command, ...args].some((part) => part.includes('connector-gate')));
  return hook && (hook.args ? [hook.command, ...hook.args] : [...hook.command.matchAll(/'([^']*)'|\S+/g)].map((m) => m[1] ?? m[0]));
}
const gatePolicyOf = (gate) => decodeGatePolicy(gate[gate.indexOf('--policy') + 1]);

// Stands in for `codex app-server`, so no installed Codex is ever run.
const codexStub = `const fs = require('node:fs');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  fs.appendFileSync(process.env.HOME + '/stub-codex-requests', method + '\\n');
  const result = {
    initialize: {},
    'app/installed': { apps: [{ id: 'connector_made_up', runtimeName: 'Notes', enabled: true, callable: true }] },
    'config/read': { config: {} },
    'mcpServerStatus/list': { data: [{ name: 'codex_apps', runtimeStatus: null, toolsError: null, tools: {
      'notes.search': { name: 'notes.search', title: 'search', annotations: { readOnlyHint: true },
        _meta: { connector_id: 'connector_made_up', connector_name: 'Notes', link_id: 'link_made_up' } },
    } }] },
  }[method];
  process.stdout.write(JSON.stringify(result ? { id, result } : { id, error: { code: -32601, message: 'no' } }) + '\\n');
});
`;
const codexRows = (report) => report?.services.filter((row) => row.agent === 'codex');
const codexRequests = (bridge) => {
  const file = path.join(bridge.home, 'stub-codex-requests');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
};

async function boot({ connectors, journalFeatures = { integrations_v1: true }, ...options }) {
  const bridge = await startBridge({
    // The start also runs the version check, which is slow on a busy machine.
    postTimeoutMs: 5000,
    interactive: false, journalFeatures, localMcpConfig, claudeServers, codexStub, ...options,
    env: { BRIDGE_CLAUDEAI_CONNECTORS: connectors ? '1' : '0' },
  });
  await bridge.startSession();
  await bridge.echo('hello');
  return bridge;
}

describe('integrations report from a running bridge', () => {
  it('reports what a connectors session lists at its start', async () => {
    const bridge = await boot({ connectors: true });
    try {
      expect(gmail(reports(bridge)[0])).toMatchObject({ connected: null, when: 'every_chat', access: 'read', blocked: null });
      await expect.poll(() => gmail(reports(bridge).at(-1))?.connected).toBe(true);
      expect(reports(bridge).at(-1).services.find((row) => row.id === 'reference')).toMatchObject({ connected: false, when: 'off' });
      const saved = JSON.parse(fs.readFileSync(path.join(bridge.home, '.matron-bridge-integrations.json'), 'utf8'));
      expect(saved.services.find((row) => row.id === 'gmail')?.connected).toBe(true);
    } finally {
      await bridge.close();
    }
  }, 30000);

  // The bridge does not run Codex on Windows.
  it.skipIf(process.platform === 'win32')('adds what Codex can reach once it has read it', async () => {
    const bridge = await boot({ connectors: true });
    try {
      await expect.poll(() => codexRows(reports(bridge).at(-1))?.map((row) => [row.id, row.connected, row.access]),
        { timeout: 10_000 }).toEqual([['notes', true, 'read'], ['gmail', null, null], ['reference', null, null]]);
    } finally {
      await bridge.close();
    }
  }, 30000);

  it('learns nothing from a session that runs without connectors', async () => {
    const bridge = await boot({ connectors: false });
    try {
      expect(reports(bridge).length).toBeGreaterThan(0);
      for (const report of reports(bridge)) expect(gmail(report)).toMatchObject({ connected: null, when: 'per_chat' });
      expect(fs.existsSync(path.join(bridge.home, '.matron-bridge-integrations.json'))).toBe(false);
    } finally {
      await bridge.close();
    }
  }, 30000);

  it('says why connectors are off when Claude Code is too old, and starts the session without them', async () => {
    const bridge = await boot({ connectors: true, claudeVersion: '2.1.294' });
    try {
      await expect.poll(() => gmail(reports(bridge).at(-1))?.blocked).toBe('agent_too_old');
      for (const report of reports(bridge)) expect(gmail(report)).toMatchObject({ connected: null });
      const launches = fs.readFileSync(path.join(bridge.home, 'stub-launches'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).args)
        .filter((args) => args.includes('--session-id'));
      expect(launches.length).toBeGreaterThan(0);
      for (const args of launches) expect(args).toContain('--strict-mcp-config');
    } finally {
      await bridge.close();
    }
  }, 30000);

  describe('with the owner\'s settings', () => {
    const DEVICE = 7;
    const setting = (id, when) => ({ id, agent: 'claude', when });
    const settingsOf = (bridge) => JSON.parse(fs.readFileSync(path.join(bridge.home, '.matron-bridge-integration-settings.json'), 'utf8'));
    const bootWith = (rev, services, { connectors, ...options }) => startBridge({
      postTimeoutMs: 5000, interactive: false, claudeServers, codexStub, ...options,
      journalFeatures: { integrations_v1: true, integrations_settings_v1: true },
      journalHello: { device_id: DEVICE, name: 'box-a', integrations_settings: { rev, services } },
      env: { BRIDGE_CLAUDEAI_CONNECTORS: connectors ? '1' : '0' },
    });
    const change = (bridge, rev, services, device_id = DEVICE) => bridge.sendControl({ kind: 'integrations_settings', device_id, rev, services });
    const revReported = (bridge, rev) => expect.poll(() => reports(bridge).at(-1)?.settings_rev).toBe(rev);
    // What a new chat was launched with, and its gate as Claude Code would run it.
    async function launch(bridge, command) {
      const { claudeSessionId } = await bridge.startSession(command);
      const find = () => bridge.stubLaunches().find(({ args }) => args.includes(claudeSessionId));
      await expect.poll(find).toBeTruthy();
      return launchOf(find().args);
    }
    function launchOf(args) {
      const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
      const gate = gateOf(settings);
      return {
        strict: args.includes('--strict-mcp-config'),
        gate,
        servers: gate && gatePolicyOf(gate).servers,
        call(tool) {
          const r = spawnSync(gate[0], gate.slice(1), { input: JSON.stringify({ tool_name: tool }), encoding: 'utf8',
            env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` } });
          expect(r.status).toBe(0);
          return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : null;
        },
      };
    }

    it('gives new chats a service that is switched on, and takes it from open ones when it goes off', async () => {
      const bridge = await bootWith(3, [setting('gmail', 'every_chat')], { connectors: false });
      try {
        await revReported(bridge, 3);
        expect(gmail(reports(bridge)[0])).toMatchObject({ when: 'every_chat', access: 'read', settable: true });
        const chat = await launch(bridge);
        expect(chat.strict).toBe(false);
        expect(Object.keys(chat.servers)).toEqual(['claude_ai_Gmail']);
        expect(chat.servers.claude_ai_Gmail).toContain('get_message');
        expect(chat.servers.claude_ai_Gmail).not.toContain('send_message');
        expect(chat.gate).not.toContain('--chosen');
        await expect.poll(() => bridge.frames.some((frame) => frame.status?.extras?.includes('connectors'))).toBe(true);
        expect(chat.call('mcp__claude_ai_Gmail__get_message')).toBeNull();

        change(bridge, 4, [setting('gmail', 'off')], DEVICE + 1);
        change(bridge, 2, [setting('gmail', 'off')]);
        await revReported(bridge, 2);
        expect(reports(bridge).map((report) => report.settings_rev)).not.toContain(4);
        expect(gmail(reports(bridge).at(-1))).toMatchObject({ when: 'off', access: null });
        expect(settingsOf(bridge)).toMatchObject({ record: { rev: 2 }, policy: { every: {}, perChat: {} } });
        expect(chat.call('mcp__claude_ai_Gmail__get_message')).toContain('The owner turned Gmail off on the Integrations page');
        expect(await launch(bridge)).toMatchObject({ strict: true, gate: undefined });
      } finally {
        await bridge.close();
      }
    }, 30000);

    it('holds an interactive chat to the same gate', async () => {
      const bridge = await bootWith(1, [setting('gmail', 'every_chat')], { connectors: false, interactive: true });
      try {
        await revReported(bridge, 1);
        const chat = await launch(bridge);
        expect(chat.strict).toBe(false);
        expect(chat.call('mcp__claude_ai_Gmail__get_message')).toBeNull();
        change(bridge, 2, [setting('gmail', 'off')]);
        await revReported(bridge, 2);
        expect(chat.call('mcp__claude_ai_Gmail__get_message')).toContain('The owner turned Gmail off');
        expect(await launch(bridge)).toMatchObject({ strict: true, gate: undefined });
      } finally {
        await bridge.close();
      }
    }, 30000);

    it('gives one chat only the services picked for it, also after a restart', async () => {
      const both = [setting('gmail', 'per_chat'), setting('google_drive', 'per_chat'), setting('google_calendar', 'off')];
      const bridge = await bootWith(1, both, { connectors: false });
      const GMAIL = 'mcp__claude_ai_Gmail__get_message';
      const DRIVE = 'mcp__claude_ai_Google_Drive__search_files';
      try {
        await revReported(bridge, 1);
        const offered = (await bridge.rpc('recent_folders', {}, DEVICE + 1)).result.connector_options;
        expect(offered).toEqual([{ value: 'gmail', label: 'Gmail', access: 'read' }, { value: 'google_drive', label: 'Google Drive', access: 'read' }]);
        const { result } = await bridge.rpc('start', { connectors: ['gmail', 'google_calendar'] }, DEVICE + 1);
        expect(result).toMatchObject({ connectors: ['gmail'], connectors_off: ['google_calendar'] });
        await expect.poll(() => JSON.stringify(bridge.frames)).toContain('Not on in this chat: Google Calendar.');
        const launched = () => bridge.stubLaunches().filter(({ args }) => args.includes(result.convo_id));
        await expect.poll(() => launched().length).toBe(1);
        const chat = launchOf(launched()[0].args);
        expect(Object.keys(chat.servers)).toEqual(['claude_ai_Gmail']);
        expect(chat.call(GMAIL)).toBeNull();
        expect(chat.call(DRIVE)).not.toBeNull();

        bridge.sendText(result.convo_id,'/restart --browser --connectors');
        await expect.poll(() => launched().length).toBe(2);
        const again = launchOf(launched()[1].args);
        expect(Object.keys(again.servers)).toEqual(['claude_ai_Gmail']);
        expect(again.call(GMAIL)).toBeNull();
        expect(again.call(DRIVE)).not.toBeNull();

        change(bridge, 2, [setting('gmail', 'off'), setting('google_drive', 'per_chat')]);
        await revReported(bridge, 2);
        expect(again.call(GMAIL)).toContain('The owner turned Gmail off');
      } finally {
        await bridge.close();
      }
    }, 40000);

    it('outranks a box that has connectors on for every chat', async () => {
      const bridge = await bootWith(1, [setting('gmail', 'off')], { connectors: true, localMcpConfig: { connectors: { gmail: { allow: ['get_message', 'send_message'] } } } });
      try {
        await revReported(bridge, 1);
        expect(await launch(bridge)).toMatchObject({ strict: true, gate: undefined });
        change(bridge, 2, [setting('gmail', 'per_chat')]);
        await revReported(bridge, 2);
        expect(await launch(bridge)).toMatchObject({ strict: true, gate: undefined });
        const chosen = await launch(bridge, '/start --connectors');
        expect(chosen.strict).toBe(false);
        expect(chosen.gate).toContain('--chosen');
        expect(chosen.servers.claude_ai_Gmail).not.toContain('send_message');
        expect(chosen.call('mcp__claude_ai_Gmail__get_message')).toBeNull();
      } finally {
        await bridge.close();
      }
    }, 30000);
  });

  it('follows the box alone against a journal without the settings', async () => {
    const bridge = await boot({ connectors: true });
    try {
      for (const report of reports(bridge)) {
        expect(report).not.toHaveProperty('settings_rev');
        expect(JSON.stringify(report)).not.toContain('settable');
      }
      const file = path.join(bridge.home, '.matron-bridge-integration-settings.json');
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ v: 1, record: null, policy: { every: { claude_ai_Gmail: ['get_message'] }, perChat: {} } });
      const { args } = bridge.stubLaunches().find((launched) => launched.args.includes('--session-id'));
      const gate = gateOf(JSON.parse(args[args.indexOf('--settings') + 1]));
      expect(gate.slice(-2)).toEqual(['--settings', file]);
      expect(gatePolicyOf(gate).servers).toEqual({ claude_ai_Gmail: ['get_message'] });
    } finally {
      await bridge.close();
    }
  }, 30000);

  it('sends nothing to a journal that does not offer the feature', async () => {
    const bridge = await boot({ connectors: true, journalFeatures: {} });
    try {
      expect(reports(bridge)).toEqual([]);
      expect(codexRequests(bridge)).not.toContain('mcpServerStatus/list');
    } finally {
      await bridge.close();
    }
  }, 30000);
});
