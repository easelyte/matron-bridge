import { describe, expect, it, vi } from 'vitest';
import {
  CODEX_INTEGRATIONS_REFRESH_MS, codexServiceRows, codexToolAllowed, createCodexIntegrationsRefresher, readCodexApps,
} from '../lib/codex-integrations.js';
import { parseConnectorPolicy } from '../lib/claudeai-connectors.js';
import { createIntegrationsReportStore } from '../lib/integrations-report.js';

const tool = (title, {
  service = 'Gmail', connector = `connector_${service}`, link = 'link_made_up', name = `${service}.${title}`,
  readOnly, destructive, openWorld,
} = {}) => ({
  name,
  title,
  annotations: {
    ...(readOnly === undefined ? {} : { readOnlyHint: readOnly }),
    ...(destructive === undefined ? {} : { destructiveHint: destructive }),
    ...(openWorld === undefined ? {} : { openWorldHint: openWorld }),
  },
  _meta: { connector_id: connector, connector_name: service, link_id: link },
});
const harmless = { destructive: false, openWorld: false };
const installed = (tools, callable = true) => [...new Set(tools.map((entry) => entry._meta?.connector_id))]
  .map((id) => ({ id, runtimeName: null, enabled: callable, callable }));
const rows = (tools, apps, list = installed(tools)) => codexServiceRows({ apps: list, config: { apps }, tools }, 7);

describe('which tools Codex allows', () => {
  const send = tool('send', { connector: 'c', name: 'mail.send', destructive: true, openWorld: true });
  const app = (settings, defaults = null) => ({ _default: defaults, c: settings });

  it.each([
    ['no apps config', null, true],
    ['nothing set', app({ enabled: null }), true],
    ['app off beats an enabled tool', app({ enabled: false, tools: { send: { enabled: true } } }), false],
    ['_default off reaches an app with no entry', { _default: { enabled: false } }, false],
    ['the app being on beats _default off', app({ enabled: true }, { enabled: false }), true],
    ['tool off by name', app({ tools: { 'mail.send': { enabled: false } } }), false],
    ['tool off by title', app({ tools: { send: { enabled: false } } }), false],
    ['the name entry wins over the title one', app({ tools: { 'mail.send': { enabled: true }, send: { enabled: false } } }), true],
    ['a name entry hides the title one even when it sets nothing', app({ tools: { 'mail.send': { enabled: null }, send: { enabled: false } } }), true],
    ['default_tools_enabled off', app({ default_tools_enabled: false }), false],
    ['default_tools_enabled beats the hints', app({ default_tools_enabled: true, destructive_enabled: false }), true],
    ['an enabled tool beats default_tools_enabled', app({ default_tools_enabled: false, tools: { send: { enabled: true } } }), true],
    ['destructive off for the app', app({ destructive_enabled: false }), false],
    ['open world off for the app', app({ open_world_enabled: false }), false],
    ['destructive off in _default', app({ destructive_enabled: null }, { destructive_enabled: false }), false],
    ['open world off in _default', app({ open_world_enabled: null }, { open_world_enabled: false }), false],
    ['the app overrides _default', app({ destructive_enabled: true, open_world_enabled: true }, { destructive_enabled: false, open_world_enabled: false }), true],
  ])('%s', (_case, apps, allowed) => {
    expect(codexToolAllowed({ apps }, send)).toBe(allowed);
  });

  it('counts a missing hint as true and lets a harmless tool through', () => {
    for (const setting of ['destructive_enabled', 'open_world_enabled']) {
      const apps = { c: { [setting]: false } };
      expect(codexToolAllowed({ apps }, tool('unhinted', { connector: 'c' }))).toBe(false);
      expect(codexToolAllowed({ apps }, tool('safe', { connector: 'c', ...harmless }))).toBe(true);
    }
  });

  it('allows nothing with the apps feature off', () => {
    expect(codexToolAllowed({ features: { apps: false } }, send)).toBe(false);
  });
});

describe('Codex service rows', () => {
  const read = tool('search', { readOnly: true, ...harmless });
  const draft = tool('create_draft', { readOnly: false, ...harmless });

  it('reports Gmail limited to reading, and write once drafting is allowed', () => {
    const settings = { default_tools_enabled: false, tools: { search: { enabled: true } } };
    expect(rows([read, draft], { connector_Gmail: settings })).toEqual([
      { id: 'gmail', agent: 'codex', name: 'Gmail', connected: true, checked_at: 7, when: 'every_chat', access: 'read', blocked: null },
    ]);
    settings.tools.create_draft = { enabled: true };
    expect(rows([read, draft], { connector_Gmail: settings })[0]).toMatchObject({ access: 'write' });
  });

  it('reports an unlimited service as write, an unhinted one as unknown and a disabled one as off', () => {
    const calendar = tool('create_event', { service: 'Google Calendar', readOnly: false });
    expect(rows([calendar])[0]).toMatchObject({ id: 'google_calendar', access: 'write' });
    expect(rows([read, tool('other')])[0]).toMatchObject({ access: 'unknown' });
  });

  it('takes on or off from Codex, not from the settings it can read itself', () => {
    expect(rows([draft], undefined, installed([draft], false))[0]).toMatchObject({ connected: true, when: 'off', access: null });
    expect(rows([draft], { connector_Gmail: { enabled: false } })[0]).toMatchObject({ when: 'every_chat', access: 'unknown' });
    expect(rows([draft], undefined, [])).toEqual([]);
  });

  it('uses Codex\'s name for an app whose tools do not carry one', () => {
    const { connector_name: _name, ...meta } = draft._meta;
    const list = [{ id: 'connector_Gmail', runtimeName: 'Gmail', enabled: true, callable: true }];
    expect(rows([read, { ...draft, _meta: meta }], undefined, list)).toMatchObject([{ id: 'gmail', name: 'Gmail', access: 'write' }]);
  });

  it('ignores tools the model is never offered', () => {
    const only = (visibility) => ({ ...draft, _meta: { ...draft._meta, ui: { visibility } } });
    expect(rows([read, only(['app'])])[0]).toMatchObject({ access: 'read' });
    expect(rows([read, only(['app', 'model'])])[0]).toMatchObject({ access: 'write' });
    expect(rows([read, { ...draft, _meta: { ...draft._meta, _codex_apps: { synthetic_link: true } } }])[0]).toMatchObject({ access: 'read' });
  });

  it('leaves out built-ins and names it cannot report', () => {
    expect(rows([
      tool('a', { service: 'Built In', link: 'implicit_link::connector_made_up' }),
      tool('b', { service: 'Other Built In', connector: 'connector_openai_thing' }),
      tool('c', { service: 'x'.repeat(65) }),
      tool('d', { service: '  ' }),
      { name: 'bare', annotations: {} },
    ])).toEqual([]);
  });

  it('merges connectors of one name and sorts by id, whatever order the list came in', () => {
    const tools = [
      tool('write', { service: 'Zeta', readOnly: false }),
      tool('search', { connector: 'first', readOnly: true }),
      tool('send', { service: 'gmail', connector: 'second', readOnly: false }),
    ];
    const merged = rows(tools);
    expect(merged.map((row) => [row.id, row.name, row.access])).toEqual([['gmail', 'Gmail', 'write'], ['zeta', 'Zeta', 'write']]);
    expect(rows([...tools].reverse())).toEqual(merged);
  });

  it('puts neither account, connector, link nor tool names in a row', () => {
    expect(JSON.stringify(rows([draft]))).not.toMatch(/connector_|link_made_up|create_draft/);
  });
});

describe('Codex rows in the report', () => {
  const connectors = { Gmail: { allow: ['get_message'] }, Records: { allow: [] } };
  const store = () => createIntegrationsReportStore({ config: { connectors }, policy: parseConnectorPolicy(connectors) });
  const codexOnly = (report) => report.services.filter((row) => row.agent === 'codex');
  const codex = (tools) => ({ checked_at: 7, rows: rows(tools) });

  it('has no Codex rows before a successful read', () => {
    expect(codexOnly(store().build())).toEqual([]);
    expect(codexOnly(store().build({ codex: null }))).toEqual([]);
  });

  it('adds an off row for each service only Claude has, without calling it disconnected', () => {
    const report = store().build({ codex: codex([tool('search', { readOnly: true })]) });
    expect(codexOnly(report)).toEqual([
      expect.objectContaining({ id: 'gmail', connected: true, access: 'read' }),
      { id: 'records', agent: 'codex', name: 'Records', connected: null, checked_at: 7, when: 'off', access: null, blocked: null },
    ]);
    expect(report.services.map((row) => row.agent)).toEqual(['claude', 'claude', 'codex', 'codex']);
  });

  it('keeps configured Claude services, then connected Codex ones, when the list is full', () => {
    const report = (count) => {
      const full = store();
      full.noteInit({
        type: 'system', subtype: 'init',
        mcp_servers: Array.from({ length: count }, (_, i) => ({ name: `claude.ai Extra${i}`, status: 'connected' })),
      }, { connectorsOn: true, at: 1 });
      return full.build({ codex: codex([tool('search', { service: 'Notes' })]) });
    };
    const crowded = report(64).services;
    expect(crowded).toHaveLength(64);
    expect(crowded.filter((row) => row.agent === 'codex').map((row) => row.id)).toEqual(['notes']);
    expect(crowded.map((row) => row.id)).toEqual(expect.arrayContaining(['gmail', 'records']));
    // Room for one off row only.
    const nearly = report(60).services;
    expect(nearly).toHaveLength(64);
    expect(codexOnly({ services: nearly }).map((row) => row.connected)).toEqual([true, null]);
  });
});

describe('reading Codex apps', () => {
  const server = (extra) => ({ name: 'codex_apps', runtimeStatus: null, toolsError: null, tools: { 'a.b': tool('b') }, ...extra });
  const query = (status, config = { config: { apps: null } }, list = { apps: [] }) => async (callback) => callback(
    async (method) => ({ 'app/installed': list, 'config/read': config, 'mcpServerStatus/list': status }[method]),
  );

  it('refreshes Codex\'s apps first, then asks for settings and tools with room for a large list', async () => {
    const request = vi.fn(async (method) => ({
      'app/installed': { apps: [{ id: 'c' }] }, 'config/read': { config: {} }, 'mcpServerStatus/list': { data: [server()] },
    }[method]));
    const run = vi.fn((callback) => callback(request));
    await expect(readCodexApps({ cwd: '/work', query: run })).resolves.toEqual({ apps: [{ id: 'c' }], config: {}, tools: [tool('b')] });
    expect(request.mock.calls).toEqual([
      ['app/installed', { forceRefresh: true }],
      ['config/read', { cwd: '/work', includeLayers: false }],
      ['mcpServerStatus/list', { serverName: 'codex_apps', detail: 'toolsAndAuthOnly' }],
    ]);
    expect(run.mock.calls[0][1]).toEqual({ cwd: '/work', timeoutMs: 45_000, maxBuffer: 16 * 1024 * 1024 });
  });

  it('reads no apps server as nothing connected, and a connected one as its tools', async () => {
    await expect(readCodexApps({ query: query({ data: [] }) })).resolves.toMatchObject({ tools: [] });
    await expect(readCodexApps({ query: query({ data: [server({ runtimeStatus: 'connected' })] }) }))
      .resolves.toMatchObject({ tools: [tool('b')] });
  });

  it.each([
    ['a list error', { data: [server({ toolsError: 'startup failed', tools: {} })] }],
    ...['notStarted', 'starting', 'authenticationRequired', 'failed', 'cancelled', 'disabled']
      .map((runtimeStatus) => [`a ${runtimeStatus} server`, { data: [server({ runtimeStatus, tools: {} })] }]),
    ['an unread page', { data: [], nextCursor: '1' }],
    ['a reply without a list', {}],
    ['a server without a tool list', { data: [server({ tools: undefined })] }],
  ])('fails on %s', async (_case, status) => {
    await expect(readCodexApps({ query: query(status) })).rejects.toThrow('not readable');
  });

  it('fails without settings or without Codex\'s own list', async () => {
    await expect(readCodexApps({ query: query({ data: [] }, {}) })).rejects.toThrow('not readable');
    await expect(readCodexApps({ query: query({ data: [] }, undefined, {}) })).rejects.toThrow('not readable');
  });
});

describe('Codex apps refresher', () => {
  const tools = [tool('search', { readOnly: true })];
  const apps = { apps: installed(tools), config: {}, tools };
  function refresher(options = {}) {
    const state = { now: 100, enabled: true, available: true };
    const read = vi.fn(async () => apps);
    const onRead = vi.fn();
    const warn = vi.fn();
    const made = createCodexIntegrationsRefresher({
      read, onRead, warn, now: () => state.now,
      enabled: () => state.enabled, available: () => state.available, ...options,
    });
    return { ...made, state, read, onRead, warn };
  }

  it('reads at most every 30 minutes and hands over the rows', async () => {
    const codex = refresher();
    expect(codex.snapshot()).toBeNull();
    await codex.refresh();
    expect(codex.snapshot()).toMatchObject({ checked_at: 100, rows: [{ id: 'gmail', checked_at: 100 }] });
    expect(codex.onRead).toHaveBeenCalledTimes(1);
    codex.state.now += CODEX_INTEGRATIONS_REFRESH_MS - 1;
    expect(codex.refresh()).toBeNull();
    codex.state.now++;
    await codex.refresh();
    expect(codex.read).toHaveBeenCalledTimes(2);
    expect(CODEX_INTEGRATIONS_REFRESH_MS).toBe(30 * 60 * 1000);
  });

  it('runs one read at a time', async () => {
    let finish;
    const read = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const codex = refresher({ read });
    const first = codex.refresh();
    codex.state.now += CODEX_INTEGRATIONS_REFRESH_MS;
    expect(codex.refresh()).toBe(first);
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    finish(apps);
    await first;
  });

  it('drops the rows when a read fails, tries again on the next call and warns once without details', async () => {
    const codex = refresher();
    await codex.refresh();
    codex.read.mockRejectedValue(new Error('sample-private-detail'));
    codex.state.now += CODEX_INTEGRATIONS_REFRESH_MS;
    await codex.refresh();
    expect(codex.snapshot()).toBeNull();
    expect(codex.onRead).toHaveBeenCalledTimes(2);
    await codex.refresh();
    expect(codex.read).toHaveBeenCalledTimes(3);
    expect(codex.warn.mock.calls).toEqual([['[integrations-report] codex read failed']]);
    codex.read.mockResolvedValue(apps);
    await codex.refresh();
    expect(codex.snapshot()).toMatchObject({ rows: [{ id: 'gmail' }] });
  });

  it('drops the rows at once on a login change and reads again, even offline', async () => {
    const codex = refresher();
    await codex.refresh();
    codex.read.mockResolvedValue({ apps: [], config: {}, tools: [] });
    const reading = codex.loginChanged();
    expect(codex.snapshot()).toBeNull();
    expect(codex.onRead).toHaveBeenCalledTimes(2);
    await reading;
    expect(codex.snapshot()).toEqual({ checked_at: 100, rows: [] });
    codex.state.enabled = false;
    expect(codex.loginChanged()).toBeNull();
    expect(codex.snapshot()).toBeNull();
  });

  it('discards a read the login changed under and starts another', async () => {
    const finish = [];
    const codex = refresher({ read: () => new Promise((resolve) => { finish.push(resolve); }) });
    codex.refresh();
    await Promise.resolve();
    codex.loginChanged();
    finish[0](apps);
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    expect(codex.snapshot()).toBeNull();
    finish[1]({ apps: [], config: {}, tools: [] });
    await vi.waitFor(() => expect(codex.snapshot()).toEqual({ checked_at: 100, rows: [] }));
  });

  it('reads nothing while the report is not wanted, and drops rows where Codex cannot run', async () => {
    const codex = refresher();
    codex.state.enabled = false;
    expect(codex.refresh()).toBeNull();
    codex.state.enabled = true;
    await codex.refresh();
    codex.state.available = false;
    for (let i = 0; i < 2; i++) expect(codex.refresh()).toBeNull();
    expect(codex.snapshot()).toBeNull();
    expect(codex.onRead).toHaveBeenCalledTimes(2);
    expect(codex.read).toHaveBeenCalledTimes(1);
  });
});
