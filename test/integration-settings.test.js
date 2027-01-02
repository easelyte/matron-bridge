import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeGatePolicy } from '../lib/claudeai-connectors.js';
import { integrationCatalogue } from '../lib/integration-catalogue.js';
import { connectorGateEntry } from '../lib/permission-prompt.js';
import { chatServers, createConnectorPicks, createIntegrationSettings, effectivePolicy, parseRecord, parseSettingsFile } from '../lib/integration-settings.js';

const HOOK = fileURLToPath(new URL('../hooks/connector-gate.mjs', import.meta.url));
const reads = (id) => [...integrationCatalogue.get(id).read].sort();
const entry = (id, when, agent = 'claude') => ({ id, agent, when });
const record = (...services) => parseRecord({ rev: 1, services });
// What the box's own config lists: a write tool, a service with no reviewed list.
const LOCAL = { claude_ai_Gmail: ['get_message', 'send_message'], claude_ai_Notes: ['find'] };

let dir;
let file;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-settings-'));
  file = path.join(dir, 'settings.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('effective policy', () => {
  const gmail = { claude_ai_Gmail: reads('gmail') };
  const notes = { claude_ai_Notes: ['find'] };
  it.each([
    ['nothing saved, on by default', true, null, LOCAL, {}],
    ['nothing saved, not on by default', false, null, {}, LOCAL],
    ['an empty record, on by default', true, record(), LOCAL, {}],
    ['off, on by default', true, record(entry('gmail', 'off')), notes, {}],
    ['off, not on by default', false, record(entry('gmail', 'off')), {}, notes],
    ['every chat drops the local write tool', true, record(entry('gmail', 'every_chat')), { ...notes, ...gmail }, {}],
    ['every chat on a box that is not on by default', false, record(entry('gmail', 'every_chat')), gmail, notes],
    ['per chat on a box that is on by default', true, record(entry('gmail', 'per_chat')), notes, gmail],
    ['per chat, not on by default', false, record(entry('gmail', 'per_chat')), {}, { ...notes, ...gmail }],
    ['a service the box does not list', false, record(entry('google_drive', 'every_chat')), { claude_ai_Google_Drive: reads('google_drive') }, LOCAL],
    ['a saved service with no reviewed list', true, record(entry('notes', 'every_chat')), { claude_ai_Gmail: LOCAL.claude_ai_Gmail }, {}],
  ])('%s', (_label, onByDefault, saved, every, perChat) => {
    expect(effectivePolicy({ servers: LOCAL, onByDefault, record: saved })).toEqual({ every, perChat });
  });

  it.each(['claude_ai_gmail', 'claude_ai_GMAIL', 'claude_ai_Gmail'])('takes %s from the box when gmail is saved', (server) => {
    const policy = (when) => effectivePolicy({ servers: { [server]: ['get_message', 'send_message'] }, onByDefault: true, record: record(entry('gmail', when)) });
    expect(policy('off')).toEqual({ every: {}, perChat: {} });
    expect(policy('every_chat')).toEqual({ every: gmail, perChat: {} });
  });

  it('names every reviewed service the way Claude names its server, and lists read tools only', () => {
    const { every } = effectivePolicy({ record: record(...[...integrationCatalogue.keys()].map((id) => entry(id, 'every_chat'))) });
    expect(Object.keys(every).sort()).toEqual(['claude_ai_Gmail', 'claude_ai_Google_Calendar', 'claude_ai_Google_Drive']);
    const writes = [...integrationCatalogue.values()].flatMap(({ write }) => [...write]);
    expect(Object.values(every).flat().filter((tool) => writes.includes(tool))).toEqual([]);
  });

  it('gives the per-chat part only to a chat that chose connectors', () => {
    const policy = { every: { a: ['x'] }, perChat: { b: ['y'] } };
    expect(chatServers(policy, false)).toEqual({ a: ['x'] });
    expect(chatServers(policy, true)).toEqual({ a: ['x'], b: ['y'] });
    expect(chatServers({ ...policy, perChat: { claude_ai_Gmail: ['y'], claude_ai_Google_Drive: ['z'] } }, ['gmail', 'notes']))
      .toEqual({ a: ['x'], claude_ai_Gmail: ['y'] });
  });
});

describe('reading a record', () => {
  it.each([
    [null], ['text'], [{}], [{ rev: 1 }], [{ rev: 1, services: {} }], [{ services: [] }], [{ rev: null, services: [] }],
    [{ rev: -1, services: [] }], [{ rev: 1.5, services: [] }], [{ rev: '1', services: [] }], [{ rev: 2 ** 53, services: [] }],
  ])('refuses %j', (raw) => expect(parseRecord(raw)).toBeNull());

  const services = (...entries) => Object.fromEntries(parseRecord({ rev: 0, services: entries }).services);
  it.each([
    ['an unknown setting', [entry('gmail', 'always')], { gmail: 'off' }],
    ['no setting', [{ id: 'gmail', agent: 'claude' }], { gmail: 'off' }],
    ['no agent', [{ id: 'gmail', when: 'every_chat' }], { gmail: 'off' }],
    ['a service named twice', [entry('gmail', 'every_chat'), entry('gmail', 'every_chat')], { gmail: 'off' }],
    ['a service named three times', [entry('gmail', 'off'), entry('gmail', 'per_chat'), entry('gmail', 'every_chat')], { gmail: 'off' }],
    ['an id in another spelling', [entry('Gmail', 'every_chat')], { gmail: 'off' }],
    ['no reviewed list', [entry('notes', 'every_chat')], { notes: 'off' }],
    ['another agent', [entry('gmail', 'every_chat', 'codex')], {}],
    ['another agent beside Claude', [entry('gmail', 'off', 'codex'), entry('gmail', 'per_chat')], { gmail: 'per_chat' }],
    ['one bad entry beside a good one', [entry('gmail', 'always'), entry('google_drive', 'per_chat')], { gmail: 'off', google_drive: 'per_chat' }],
    ['an entry that names no service', [entry('gmail', 'every_chat'), null], { gmail: 'every_chat', google_calendar: 'off', google_drive: 'off' }],
  ])('%s', (_label, entries, expected) => expect(services(...entries)).toEqual(expected));
});

describe('the settings in force', () => {
  const make = (options = {}) => {
    const warn = vi.fn();
    const settings = createIntegrationSettings({ file, servers: LOCAL, onByDefault: true, identity: () => ({ deviceId: 7 }), warn, ...options });
    settings.save();
    return { settings, warn };
  };
  const hello = (settings, rev, ...services) => settings.apply({ device_id: 7, rev, services }, { fromHello: true });
  const saved = () => parseSettingsFile(fs.readFileSync(file, 'utf8'));
  const gmailTools = (settings, chosen = false) => settings.forChat(chosen).claude_ai_Gmail;
  // The write goes through a temporary file next to the target.
  const blockWrites = () => fs.mkdirSync(`${file}.${process.pid}.tmp`);
  const allowWrites = () => fs.rmdirSync(`${file}.${process.pid}.tmp`);

  it('starts from the box itself and writes its policy where the hook finds it', () => {
    const { settings, warn } = make();
    expect(saved()).toEqual({ record: null, policy: { every: LOCAL, perChat: {} } });
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(settings.rev()).toBeNull();
    expect(settings.hasRecord()).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('applies any other rev, also a lower one, and nothing for the same settings again', () => {
    const { settings } = make();
    expect(hello(settings, 5, entry('gmail', 'off'))).toBe(true);
    expect(settings.rev()).toBe(5);
    expect(gmailTools(settings)).toBeUndefined();
    expect(saved().policy.every).not.toHaveProperty('claude_ai_Gmail');
    expect(hello(settings, 5, entry('gmail', 'off'))).toBe(false);
    expect(gmailTools(settings)).toBeUndefined();
    expect(hello(settings, 2, entry('gmail', 'per_chat'))).toBe(true);
    expect(settings.rev()).toBe(2);
    expect(gmailTools(settings)).toBeUndefined();
    expect(gmailTools(settings, true)).toEqual(reads('gmail'));
    // No longer saved: the box's own list counts again.
    expect(hello(settings, 3)).toBe(true);
    expect(gmailTools(settings)).toEqual(LOCAL.claude_ai_Gmail);
  });

  it('follows the journal when its settings differ from the file under the same rev', () => {
    const { settings } = make();
    hello(settings, 5, entry('gmail', 'every_chat'));
    for (const services of [[entry('gmail', 'off')], [entry('google_drive', 'off')], [entry('google_drive', 'off'), entry('gmail', 'off')]]) {
      expect(hello(settings, 5, ...services)).toBe(true);
      expect(saved().record).toEqual(parseRecord({ rev: 5, services }));
    }
    expect(hello(settings, 5, entry('gmail', 'off'), entry('google_drive', 'off'))).toBe(false);
  });

  it('keeps the last good record when one can not be read, and says so once', () => {
    const { settings, warn } = make();
    hello(settings, 5, entry('gmail', 'off'));
    expect(settings.apply({ device_id: 7, rev: 'x', services: [] }, { fromHello: true })).toBe(false);
    expect(settings.apply({ device_id: 7, rev: 6, services: 'x' })).toBe(false);
    expect(settings.rev()).toBe(5);
    expect(gmailTools(settings)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('drops live frames for another box, and any before it knows its own id', () => {
    const { settings } = make();
    const frame = { kind: 'integrations_settings', rev: 4, services: [entry('gmail', 'off')] };
    expect(settings.apply({ ...frame, device_id: 8 })).toBe(false);
    expect(settings.apply(frame)).toBe(false);
    expect(gmailTools(settings)).toEqual(LOCAL.claude_ai_Gmail);
    expect(settings.apply({ ...frame, device_id: 7 })).toBe(true);
    expect(gmailTools(settings)).toBeUndefined();
    const { settings: unnamed } = make({ identity: () => null, file: path.join(dir, 'other.json') });
    expect(unnamed.apply(frame)).toBe(false);
    expect(unnamed.hasRecord()).toBe(false);
  });

  it('holds the last record over a restart, on the config of that start', () => {
    hello(make().settings, 5, entry('gmail', 'off'));
    const { settings, warn } = make({ servers: { claude_ai_gmail: ['send_message'], claude_ai_Notes: ['find', 'more'] } });
    expect(settings.rev()).toBe(5);
    expect(saved().policy).toEqual({ every: { claude_ai_Notes: ['find', 'more'] }, perChat: {} });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', ''], ['no JSON', '{broken'], ['no version', '{"record":null,"policy":{"every":{},"perChat":{}}}'],
    ['no record', '{"v":1,"policy":{"every":{},"perChat":{}}}'],
    ['a bad record', '{"v":1,"record":{"rev":"1","services":[]},"policy":{"every":{},"perChat":{}}}'],
  ])('keeps every reviewed service off after an unreadable file (%s), also over the next restart', (_label, text) => {
    fs.writeFileSync(file, text);
    const servers = { claude_ai_Gmail: ['get_message'], claude_ai_Google_Drive: ['search_files'], claude_ai_Notes: ['find'] };
    const first = make({ servers });
    expect(first.warn).toHaveBeenCalledTimes(1);
    for (const settings of [first.settings, make({ servers }).settings]) {
      expect(settings.forChat(true)).toEqual({ claude_ai_Notes: ['find'] });
      expect(settings.rev()).toBeNull();
      expect(settings.hasRecord()).toBe(true);
    }
    const { settings } = make({ servers });
    expect(hello(settings, 0)).toBe(true);
    expect(settings.forChat(false)).toEqual(servers);
    expect(settings.rev()).toBe(0);
  });

  it('treats a file it may not open as unreadable, not as missing', () => {
    fs.mkdirSync(file);
    expect(make().settings.forChat(true)).toEqual({ claude_ai_Notes: ['find'] });
  });

  it('keeps a restriction it could not save, reports no rev and tries again', () => {
    const { settings, warn } = make();
    hello(settings, 5, entry('gmail', 'every_chat'));
    blockWrites();
    expect(hello(settings, 6, entry('gmail', 'off'))).toBe(true);
    expect(gmailTools(settings, true)).toBeUndefined();
    expect(settings.rev()).toBeNull();
    // Open chats read the file: it must not go on allowing what was taken away.
    expect(() => saved()).toThrow();
    expect(settings.retry()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    allowWrites();
    expect(hello(settings, 6, entry('gmail', 'off'))).toBe(true);
    expect(settings.rev()).toBe(6);
    expect(saved().policy.every).toEqual({ claude_ai_Notes: ['find'] });
    expect(settings.retry()).toBe(false);
  });

  it('saves on the next heartbeat too, and leaves a stricter file alone meanwhile', () => {
    const { settings } = make();
    hello(settings, 5, entry('gmail', 'off'));
    blockWrites();
    hello(settings, 6, entry('gmail', 'every_chat'));
    expect(settings.rev()).toBeNull();
    expect(saved().record.rev).toBe(5);
    allowWrites();
    expect(settings.retry()).toBe(true);
    expect(settings.rev()).toBe(6);
    expect(saved().policy.every.claude_ai_Gmail).toEqual(reads('gmail'));
  });

  it('lists what a new chat can pick, and which picks it would get', () => {
    const { settings } = make({ onByDefault: false, servers: { ...LOCAL, claude_ai_Team_Wiki: ['find'], claude_ai_Empty: [], [`claude_ai_${'x'.repeat(65)}`]: ['find'] } });
    hello(settings, 1, entry('gmail', 'every_chat'), entry('google_drive', 'per_chat'), entry('google_calendar', 'off'));
    expect(settings.choices()).toEqual([
      { id: 'notes', name: 'Notes', tools: ['find'] },
      { id: 'team_wiki', name: 'Team Wiki', tools: ['find'] },
      { id: 'google_drive', name: 'Google Drive', tools: reads('google_drive') },
    ]);
    expect(settings.usable(['google_calendar', 'google_drive', 'gmail', 'empty', 'unknown'])).toEqual(['google_drive', 'gmail']);
  });

  it('offers New Chat what a start can name, and nothing on a box with approval keys', () => {
    const { settings } = make({ onByDefault: false, servers: { ...LOCAL, [`claude_ai_${'x'.repeat(64)}`]: ['find'] } });
    hello(settings, 1, entry('google_drive', 'per_chat'));
    const said = [];
    const picks = createConnectorPicks({ gate: { enabled: false }, settings, say: (...args) => said.push(args) });
    expect(picks.options()).toEqual([
      // A tool that writes, a service without a reviewed list, and read tools only.
      { value: 'gmail', label: 'Gmail', access: 'write' }, { value: 'notes', label: 'Notes', access: 'write' },
      { value: 'x'.repeat(64), label: 'x'.repeat(64), access: 'write' }, { value: 'google_drive', label: 'Google Drive', access: 'read' },
    ]);
    picks.noteOff('chat', ['gmail', 'team_wiki']);
    expect(said).toEqual([['chat', 'Not on in this chat: Gmail, team_wiki. The setting on the Integrations page changed before the chat started.']]);
    expect(createConnectorPicks({ gate: { enabled: true }, settings, say: () => {} })).toBeNull();
  });

  it('offers connectors as soon as some chat could use a tool', () => {
    const { settings } = make({ servers: {} });
    expect(settings.offered()).toBe(false);
    hello(settings, 1, entry('gmail', 'per_chat'));
    expect(settings.offered()).toBe(true);
    hello(settings, 2, entry('gmail', 'off'));
    expect(settings.offered()).toBe(false);
  });
});

describe('the gate hook with the settings file', () => {
  const OWN = ['ask-user'];
  const gmail = { claude_ai_Gmail: ['get_message', 'get_thread'] };
  const write = (every, perChat = {}, saved = null) => fs.writeFileSync(file, JSON.stringify({ v: 1, record: saved, policy: { every, perChat } }));
  const run = (tool, { baked = gmail, args = ['--settings', file] } = {}) => {
    const r = spawnSync(process.execPath, [HOOK, '--policy', encodeGatePolicy({ own: OWN, servers: baked }), ...args],
      { input: JSON.stringify({ tool_name: tool }), encoding: 'utf8' });
    expect(r.status).toBe(0);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
  };
  const GET = 'mcp__claude_ai_Gmail__get_message';
  const denied = { hookEventName: 'PreToolUse', permissionDecision: 'deny' };

  it('allows only what both the start of the chat and the file allow', () => {
    write({ claude_ai_Gmail: ['get_message', 'list_drafts'], claude_ai_Google_Drive: ['search_files'] });
    expect(run(GET)).toBeNull();
    expect(run('mcp__claude_ai_Gmail__get_thread')).toMatchObject(denied);
    // Added to the file later: a running chat gains nothing.
    expect(run('mcp__claude_ai_Gmail__list_drafts')).toMatchObject(denied);
    expect(run('mcp__claude_ai_Google_Drive__search_files')).toMatchObject(denied);
  });

  it('counts the per-chat part only for a chat that chose connectors', () => {
    write({}, gmail);
    expect(run(GET)).toMatchObject(denied);
    expect(run(GET, { args: ['--settings', file, '--chosen'] })).toBeNull();
    expect(run(GET, { args: ['--settings', file, '--chosen-services=google_drive,gmail'] })).toBeNull();
    for (const args of [['--chosen-services=google_drive'], ['--chosen-services='], ['--chosen-services=--chosen']]) {
      expect(run(GET, { args: ['--settings', file, ...args] })).toMatchObject(denied);
    }
  });

  it.each([
    ['missing', null], ['empty', ''], ['garbage', 'garbage'], ['null', 'null'],
    ['no policy', '{"v":1,"record":null}'],
    ['another version', JSON.stringify({ v: 2, record: null, policy: { every: gmail, perChat: {} } })],
    ['no per-chat part', JSON.stringify({ v: 1, record: null, policy: { every: gmail } })],
    ['tools that are no list', JSON.stringify({ v: 1, record: null, policy: { every: { claude_ai_Gmail: 'get_message' }, perChat: {} } })],
  ])('refuses connector calls on a file that is %s, and lets the bridge\'s own servers pass', (_label, text) => {
    if (text !== null) fs.writeFileSync(file, text);
    expect(run(GET)).toMatchObject({ ...denied, permissionDecisionReason: expect.stringContaining('could not read its integration settings') });
    expect(run('mcp__ask-user__item_create')).toBeNull();
    expect(run('Read')).toBeNull();
    expect(run('mcp__other__x')).toMatchObject(denied);
  });

  it.each([['an empty path', ['--settings', '']], ['no path', ['--settings']]])('refuses connector calls when it was given %s', (_label, args) => {
    write(gmail);
    expect(run(GET, { args })).toMatchObject(denied);
    expect(run('mcp__ask-user__item_create', { args })).toBeNull();
  });

  // New code on disk, the old bridge and its chats still running.
  it('holds a chat from before the settings file to its own policy', () => {
    expect(run(GET, { args: [] })).toBeNull();
    expect(run('mcp__claude_ai_Gmail__send_message', { args: [] })).toMatchObject(denied);
    expect(run('mcp__claude_ai_Google_Drive__search_files', { args: [] })).toMatchObject(denied);
  });

  it('always gets the settings flag from this bridge', () => {
    const command = (more) => connectorGateEntry({ hooksDir: '/h', gatePolicy: { own: [], servers: {} }, platform: 'linux', ...more }).hooks[0].command;
    expect(command({ settingsFile: '/s.json' })).toContain(" --settings '/s.json'");
    expect(command({})).toMatch(/ --settings ''$/);
    expect(command({ chosen: [] })).not.toContain('--chosen');
    expect(command({ chosen: true })).toMatch(/--chosen'?$/);
    expect(command({ chosen: ['gmail', 'google_drive'] })).toMatch(/--chosen-services=gmail,google_drive'?$/);
  });

  it('says that the owner turned a service off, and not that it was never listed', () => {
    const off = { rev: 3, services: [entry('gmail', 'off')] };
    write({}, {}, off);
    const ownerOff = 'The owner turned Gmail off on the Integrations page, so its tools are not allowed in this chat.';
    expect(run(GET).permissionDecisionReason).toBe(ownerOff);
    // Also in a chat that started after it was turned off.
    expect(run(GET, { baked: {} }).permissionDecisionReason).toBe(ownerOff);
    expect(run('mcp__claude_ai_Notes__find').permissionDecisionReason).toContain('listed in the bridge\'s "connectors" config');
    write({}, gmail, { rev: 4, services: [entry('gmail', 'per_chat')] });
    expect(run(GET).permissionDecisionReason).toContain('do not allow Gmail\'s get_message in this chat any more');
    write({}, {}, { ...off, rev: null });
    expect(run(GET).permissionDecisionReason).toContain('could not read the owner\'s saved integration settings');
  });

  it('follows the owner while the chat runs', () => {
    const settings = createIntegrationSettings({ file, onByDefault: false });
    settings.apply({ rev: 1, services: [entry('gmail', 'every_chat')] }, { fromHello: true });
    const baked = settings.forChat(false);
    expect(run(GET, { baked })).toBeNull();
    settings.apply({ rev: 2, services: [entry('gmail', 'off')] }, { fromHello: true });
    expect(run(GET, { baked })).toMatchObject(denied);
  });
});
