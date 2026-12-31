import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { connectorsBlockedCode, connectorsBlockedReason, parseConnectorPolicy } from '../lib/claudeai-connectors.js';
import { createIntegrationsReportStore, createIntegrationsReporter, readIntegrationsState } from '../lib/integrations-report.js';
import { createMcpSecretStore } from '../lib/mcp-secrets.js';
import { readClaudeVersion } from '../lib/spawn-env.js';

const configuration = {
  connectors: {
    'claude.ai Gmail': { allow: ['get_message', 'search_threads'] },
    'Google Calendar': { allow: ['list_events', 'create_event', 'future_tool'] },
    'Google Drive': { allow: ['read_file_content', 'future_tool'] },
    'Project Notes': { allow: [] },
  },
  mcpExtras: {
    connectors: {},
    share: { 'show-file': { command: 'show-file' } },
    browser: { _meta: { needsSecret: true } },
    records: {
      _meta: { description: 'Search records' },
      search: { command: 'search', env: { API_KEY: { secret: 'records-credential' } } },
    },
  },
};
const init = (...servers) => ({
  type: 'system',
  subtype: 'init',
  mcp_servers: servers.map(([name, status]) => ({ name, status })),
});
function makeStore(options = {}) {
  const config = options.config ?? configuration;
  return createIntegrationsReportStore({ config, policy: parseConnectorPolicy(config.connectors), ...options });
}
function service(store, id = 'gmail') {
  return store.build().services.find((row) => row.id === id);
}

describe('integrations report', () => {
  it('reports the configured and observed services with their access and default extras', () => {
    const store = makeStore({ defaultExtras: ['connectors', 'browser'] });
    store.noteInit(init(['claude.ai Reference', 'connected'], ['local-server', 'connected']), { connectorsOn: true, at: 10 });
    expect(store.build()).toEqual({
      op: 'integrations_report', v: 1,
      services: [
        { id: 'gmail', agent: 'claude', name: 'Gmail', connected: null, checked_at: null, when: 'every_chat', access: 'read', blocked: null },
        { id: 'google_calendar', agent: 'claude', name: 'Google Calendar', connected: null, checked_at: null, when: 'every_chat', access: 'write', blocked: null },
        { id: 'google_drive', agent: 'claude', name: 'Google Drive', connected: null, checked_at: null, when: 'every_chat', access: 'unknown', blocked: null },
        { id: 'project_notes', agent: 'claude', name: 'Project Notes', connected: null, checked_at: null, when: 'off', access: null, blocked: null },
        { id: 'reference', agent: 'claude', name: 'Reference', connected: true, checked_at: 10, when: 'off', access: null, blocked: null },
      ],
      tools: [
        { id: 'browser', name: 'Browser', description: null, when: 'every_chat', needs_key: false },
        { id: 'records', name: 'Records', description: 'Search records', when: 'per_chat', needs_key: true },
      ],
    });
    const perChat = makeStore();
    perChat.noteBlocked('hooks_off');
    expect(service(perChat)).toMatchObject({ when: 'per_chat', blocked: 'hooks_off' });
    perChat.noteBlocked(null);
    expect(service(perChat)?.blocked).toBeNull();
  });

  it('learns connector statuses, ignores strict or incomplete inits and marks missing services disconnected', () => {
    const store = makeStore();
    expect(service(store)).toMatchObject({ connected: null, checked_at: null });
    store.noteInit(init(['claude.ai Gmail', 'connected'], ['claude.ai Google Calendar', 'pending']), { connectorsOn: true, at: 10 });
    expect(service(store)).toMatchObject({ connected: true, checked_at: 10 });
    expect(service(store, 'google_calendar')).toMatchObject({ connected: null, checked_at: null });
    store.noteInit(init(['claude.ai Gmail', 'failed']), { connectorsOn: false, at: 11 });
    store.noteInit({ type: 'system', subtype: 'init' }, { connectorsOn: true, at: 12 });
    store.noteInit({ ...init(), subtype: 'other' }, { connectorsOn: true, at: 13 });
    store.noteInit(init(['claude.ai Gmail', 'pending']), { connectorsOn: true, at: 14 });
    expect(service(store)).toMatchObject({ connected: true, checked_at: 10 });
    expect(service(store, 'google_calendar')).toMatchObject({ connected: false, checked_at: 14 });
    // No claude.ai entry at all: the list did not load, so nothing changes.
    expect(store.noteInit(init(['local-server', 'connected']), { connectorsOn: true, at: 15 })).toBe(false);
    expect(service(store)).toMatchObject({ connected: true, checked_at: 10 });
    store.noteInit(init(['claude.ai Reference', 'connected']), { connectorsOn: true, at: 16 });
    expect(service(store)).toMatchObject({ connected: false, checked_at: 16 });
    expect(service(store, 'project_notes')).toMatchObject({ connected: null, checked_at: null });
  });

  it('forgets what it saw under another Claude login', () => {
    const store = makeStore();
    store.noteInit(init(['claude.ai Gmail', 'connected'], ['claude.ai Reference', 'connected']), { connectorsOn: true, at: 10, login: 'a' });
    expect(store.build({ login: 'a' }).services.find((row) => row.id === 'gmail')).toMatchObject({ connected: true });
    const restored = makeStore({ state: store.snapshot() });
    const after = restored.build({ login: 'b' }).services;
    expect(after.find((row) => row.id === 'gmail')).toMatchObject({ connected: null, checked_at: null });
    expect(after.some((row) => row.id === 'reference')).toBe(false);
    store.noteInit(init(['claude.ai Google Drive', 'connected']), { connectorsOn: true, at: 11, login: 'b' });
    expect(store.snapshot()).toEqual({ login: 'b', services: [{ id: 'google_drive', name: 'Google Drive', connected: true, checked_at: 11 }] });
  });

  it('reports no access for an entry the gate would not match', () => {
    const store = makeStore({ config: { connectors: { gmail: { allow: ['send_message'] } } } });
    expect(service(store)).toMatchObject({ when: 'per_chat', access: 'write', connected: null });
    store.noteInit(init(['claude.ai Gmail', 'connected']), { connectorsOn: true, at: 10 });
    expect(service(store)).toMatchObject({ name: 'Gmail', when: 'off', access: null, connected: true });
  });

  it('keeps configured services when other connectors fill the list, and drops ones that are gone', () => {
    const store = makeStore();
    const others = Array.from({ length: 64 }, (_, i) => [`claude.ai A${i}`, 'connected']);
    store.noteInit(init(['claude.ai Gmail', 'connected'], ...others), { connectorsOn: true, at: 10 });
    expect(store.build().services).toHaveLength(64);
    expect(service(store)).toMatchObject({ connected: true });
    store.noteInit(init(['claude.ai Gmail', 'connected']), { connectorsOn: true, at: 11 });
    expect(store.build().services.map((row) => row.id)).toEqual(['gmail', 'google_calendar', 'google_drive', 'project_notes']);
  });

  it('asks for no key on behalf of a server that is left out', () => {
    const store = makeStore({ config: { mcpExtras: { mixed: {
      works: { command: 'works' },
      remote: { url: 'https://example.com/mcp', bearerToken: { secret: 'remote-credential' } },
    } } } });
    expect(store.requiredSecrets).toEqual([]);
    expect(store.build().tools).toMatchObject([{ id: 'mixed', needs_key: false }]);
  });

  it.each(['failed', 'needs-auth', 'disabled'])('checks an explicit %s status', (status) => {
    const store = makeStore();
    store.noteInit(init(['claude.ai Gmail', status]), { connectorsOn: true, at: 10 });
    expect(service(store)).toMatchObject({ connected: false, checked_at: 10 });
  });

  it('bounds sorted services and tools at 64 and truncates display text', () => {
    const longName = 'A'.repeat(81);
    const description = 'x'.repeat(201);
    const makeConfig = (size) => {
      const ids = Array.from({ length: size - 1 }, (_, i) => `item${String(i).padStart(2, '0')}`).reverse();
      return {
        connectors: Object.fromEntries([...ids, longName].map((id) => [id, { allow: [] }])),
        mcpExtras: Object.fromEntries([...ids, 'alpha'].map((id) => [id, { _meta: { description } }])),
      };
    };
    const atLimit = makeStore({ config: makeConfig(64) }).build();
    expect(atLimit.services).toHaveLength(64);
    expect(atLimit.tools).toHaveLength(64);
    expect(atLimit.services[0]?.name).toBe(longName.slice(0, 80));
    expect(atLimit.tools[0]?.description).toBe(description.slice(0, 200));
    expect(makeStore({ config: makeConfig(65) }).build()).toEqual(atLimit);
  });

  it('rebuilds needs_key using the current secret availability without revealing the reference', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integrations-'));
    try {
      const secrets = createMcpSecretStore({ dir });
      const store = makeStore();
      const publisher = { integrationsSupported: () => true, sendRoomOp: vi.fn(() => true) };
      const publish = createIntegrationsReporter({
        publisher,
        build: () => store.build({ storedSecrets: secrets.has('records-credential') ? new Set(['records-credential']) : new Set() }),
      });
      publish({ reconnect: true });
      const missing = publisher.sendRoomOp.mock.calls[0]?.[0];
      expect(missing?.tools.find((row) => row.id === 'records')?.needs_key).toBe(true);
      secrets.write('records-credential', 'sample-value');
      publish();
      const report = publisher.sendRoomOp.mock.calls[1]?.[0];
      expect(report?.tools.find((row) => row.id === 'records')?.needs_key).toBe(false);
      expect(JSON.stringify([missing, report])).not.toMatch(/records-credential|sample-value/);
      expect(JSON.stringify([missing, report])).not.toContain(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads an empty state for missing, unreadable or malformed files and restores learned status', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integrations-'));
    try {
      const file = path.join(dir, 'state.json');
      const read = () => readIntegrationsState(() => fs.readFileSync(file, 'utf8'));
      const empty = { login: '', services: [] };
      expect(read()).toEqual(empty);
      expect(readIntegrationsState(() => { throw new Error('unreadable'); })).toEqual(empty);
      atomicWriteFileSync(file, '{broken');
      expect(service(makeStore({ state: read() }))).toMatchObject({ connected: null, checked_at: null });
      atomicWriteFileSync(file, JSON.stringify({ login: '', services: [{ name: 'Gmail', connected: 'true', checked_at: 18 }] }));
      expect(read()).toEqual(empty);

      const store = makeStore();
      store.noteInit(init(['claude.ai Gmail', 'connected']), { connectorsOn: true, at: 20 });
      store.noteBlocked('hooks_off');
      atomicWriteFileSync(file, JSON.stringify(store.snapshot()));
      const restored = makeStore({ state: read() });
      expect(service(restored)).toMatchObject({ connected: true, checked_at: 20, blocked: null });
      if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sends fresh epochs and content changes, with an hourly limit for timestamp-only changes', () => {
    const store = makeStore();
    const publisher = { integrationsSupported: () => true, sendRoomOp: vi.fn(() => true) };
    const hour = 3_600_000;
    let now = 100;
    const publish = createIntegrationsReporter({ publisher, build: () => store.build(), now: () => now });
    store.noteInit(init(['claude.ai Gmail', 'connected']), { connectorsOn: true, at: now });
    publish({ reconnect: true });
    publish();
    expect(publisher.sendRoomOp).toHaveBeenCalledTimes(1);
    now += hour - 1;
    store.noteInit(init(['claude.ai Gmail', 'connected']), { connectorsOn: true, at: now });
    publish();
    expect(publisher.sendRoomOp).toHaveBeenCalledTimes(1);
    now++;
    publish();
    expect(publisher.sendRoomOp).toHaveBeenCalledTimes(2);
    now++;
    store.noteInit(init(['claude.ai Gmail', 'failed']), { connectorsOn: true, at: now });
    publish();
    expect(publisher.sendRoomOp).toHaveBeenCalledTimes(3);
    expect(publisher.sendRoomOp.mock.lastCall?.[0].services[0]).toMatchObject({ connected: false, checked_at: now });
    publish({ reconnect: true });
    expect(publisher.sendRoomOp).toHaveBeenCalledTimes(4);
    now += hour;
    publish();
    expect(publisher.sendRoomOp).toHaveBeenCalledTimes(4);
  });

  it('contains failures, warns once without error details and retries unsent content', () => {
    const warn = vi.fn();
    const publisher = { integrationsSupported: () => true, sendRoomOp: vi.fn(() => false) };
    const build = vi.fn(() => { throw new Error('sample-private-detail'); });
    const publish = createIntegrationsReporter({ publisher, build, warn });
    expect(publish()).toBe(false);
    expect(publish()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('sample-private-detail');

    build.mockReturnValue(makeStore().build());
    expect(publish()).toBe(false);
    expect(publish()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
    publisher.sendRoomOp.mockReturnValue(true);
    expect(publish()).toBe(true);
    expect(publish()).toBe(false);
    expect(publisher.sendRoomOp).toHaveBeenCalledTimes(3);
  });

  it('wires the observer to Claude init and the publisher to reconnect and heartbeat', () => {
    const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    expect(/session\.initData = event;\s+noteIntegrationsInit\(event, session\.connectorsOn\);/.test(index)).toBe(true);
    // Both launchers must put the launch verdict on the session the observer reads.
    const sessions = index.split('const session = {\n    agent: AGENT_CLAUDE,').slice(1).map((part) => part.slice(0, part.indexOf('\n  };')));
    expect(sessions).toHaveLength(2);
    for (const literal of sessions) expect(literal).toMatch(/\n {4}connectorsOn,\n/);
    expect(/publishBoxStatus\('reconnect'\);\s+publishIntegrationsReport\(\{ reconnect: true \}\);/.test(index)).toBe(true);
    expect(/publishBoxStatus\('heartbeat'\);\s+publishIntegrationsReport\(\);/.test(index)).toBe(true);
    expect(index.includes('integrationsReport.noteBlocked(connectorsBlockedCode(hookPolicy, version))')).toBe(true);
    expect(/publishIntegrationsReport\(\{ reconnect: true \}\);\s+codexIntegrations\.refresh\(\);/.test(index)).toBe(true);
    expect(/publishIntegrationsReport\(\);\s+codexIntegrations\.refresh\(\);/.test(index)).toBe(true);
    expect(index.includes('read: () => readCodexApps({ cwd: DEFAULT_WORKDIR })')).toBe(true);
    expect(index.includes('codex: codexIntegrations.snapshot(),')).toBe(true);
    expect(/onLoginComplete: s => \{\s+void refreshCodexMetadata\(s, \{ force: true \}\);\s+codexIntegrations\.refresh\(\{ force: true \}\);/.test(index)).toBe(true);
    expect(index.includes("logout\\b/i.test(text.trim())) codexIntegrations.refresh({ force: true });")).toBe(true);
    expect(index.includes("readIntegrationsState(() => fs.readFileSync(INTEGRATIONS_STATE_FILE, 'utf8'))")).toBe(true);
    expect(index.includes('atomicWriteFileSync(INTEGRATIONS_STATE_FILE, JSON.stringify(integrationsReport.snapshot()), { mode: 0o600 })')).toBe(true);
    expect(index.includes('integrationsReport.requiredSecrets.filter((name) => MCP_SECRET_STORE.has(name))')).toBe(true);
  });
});

describe('connector launch verdict', () => {
  const hooksOn = { bridgeHooksRun: true };
  const version = '2.1.295 (Claude Code)';
  const oldReason = (installed) => `claude.ai connectors are off for this session: they need Claude Code 2.1.295 or newer (older releases let a tool call through when the allow-list hook fails), and the installed version is ${installed}.`;
  const hooksReason = "claude.ai connectors are off for this session: Claude Code's managed settings stop the bridge's inline hooks from running (disableAllHooks or allowManagedHooksOnly), and the connector allow list is enforced by one.";

  it.each([
    [hooksOn, version, null, null],
    [hooksOn, '2.1.296', null, null],
    [hooksOn, '2.1.294', 'agent_too_old', oldReason('2.1.294')],
    [hooksOn, undefined, 'agent_too_old', oldReason('unreadable')],
    [hooksOn, 'invalid', 'agent_too_old', oldReason('invalid')],
    [{ bridgeHooksRun: false }, version, 'hooks_off', hooksReason],
    [undefined, version, 'hooks_off', hooksReason],
    [undefined, '2.1.294', 'agent_too_old', oldReason('2.1.294')],
  ])('preserves the launch reason and returns the matching code for %j and %s', (policy, installed, code, reason) => {
    expect(connectorsBlockedCode(policy, installed)).toBe(code);
    expect(connectorsBlockedReason(policy, installed)).toBe(reason);
  });

  it.each(['missing', 'EACCES', 'ETIMEDOUT'])('refuses when the version probe is %s', (failure) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integrations-version-'));
    try {
      const platform = process.platform === 'win32' ? 'win32' : 'linux';
      if (failure !== 'missing') {
        fs.writeFileSync(path.join(dir, platform === 'win32' ? 'claude.exe' : 'claude'), '', { mode: 0o700 });
      }
      const exec = vi.fn(() => { throw Object.assign(new Error('probe failed'), { code: failure }); });
      const installed = readClaudeVersion({
        cwd: dir, platform, baseEnv: { PATH: dir }, hostEnv: {}, execPath: path.join(dir, 'node'), exec,
      });
      expect(connectorsBlockedCode(hooksOn, installed)).toBe('agent_too_old');
      expect(connectorsBlockedReason(hooksOn, installed)).toBe(oldReason('unreadable'));
      expect(exec).toHaveBeenCalledTimes(failure === 'missing' ? 0 : 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
