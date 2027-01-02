import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPublishRedactor } from '../lib/redact.js';
import { protectOutboundHandlers, OUTBOUND_MASKED, OUTBOUND_BLOCKED, OUTBOUND_TOO_LONG, createRoomMetadataGuard, ROOM_METADATA_BLOCKED } from '../lib/outbound-redaction.js';
import { createAgentChatHandlers } from '../lib/agent-chat.js';
import { createAgentRooms } from '../lib/agent-rooms.js';
import { createSharingHandlers } from '../lib/sharing-tools.js';
import { createItemsHandlers } from '../lib/items-tools.js';
import { createMissionsHandlers } from '../lib/missions-tools.js';
import { createProjectsHandlers } from '../lib/projects-tools.js';
import { createAgentSpawnHandlers } from '../lib/agent-spawn.js';
import { createForeignSessions } from '../lib/foreign-session.js';
import { reviewTurnFor, REVIEW_MISSING_COMMENT } from '../lib/foreign-turn.js';
import { createSendAttachmentHandler } from '../lib/send-attachment.js';
import { createTransferSender } from '../lib/transfer-sender.js';
import { ordinaryEscapedJsonCases, publicationRedactionCases, STRUCTURED_SECRET } from './fixtures/redaction-text.js';

// Synthetic values only: these exercise the same policy as session output.
const VALUE = 'fixture-only-value';
const SECRET = `password=${VALUE}`;
const redact = () => createPublishRedactor({ env: {}, throwOnOversize: true });
const broken = () => { throw new Error(`unsafe error: ${VALUE}`); };
const ok = (data = {}) => ({ status: 200, data });
function masked(result, sent) {
  expect(result.status).toBeGreaterThanOrEqual(200);
  expect(result.status).toBeLessThan(300);
  expect(result.body.note).toContain(OUTBOUND_MASKED);
  expect(result.body.redacted).toBe(true);
  expect(JSON.stringify(sent)).not.toContain(VALUE);
  expect(JSON.stringify(sent)).toContain('[REDACTED:');
}
function blocked(result, sent) {
  expect(result).toEqual({ status: 503, body: { error: OUTBOUND_BLOCKED } });
  expect(sent).toEqual([]);
}

function roomFixture({ local = false, role = 'owner', state = 'joined', known = true, redactor = redact(), useDefaultRedactor = false, title = 'Fixture room', sessionTitle = '', peerName = 'box-b' } = {}) {
  const sent = [];
  const record = (route) => (...args) => { sent.push({ route, args }); return true; };
  const session = { roomId: 'session-a', alive: true, convoId: 'convo-a', claudeSessionId: 'aa11', _journalTitleHint: sessionTitle };
  const sessions = new Map([['session-a', session], ['session-b', { alive: true, convoId: 'convo-b', claudeSessionId: 'bb22' }]]);
  const rooms = createAgentRooms();
  if (known) rooms.record('room-a', { role, state, sessionRoomId: 'session-a', peerDeviceId: 3, title,
    ...(local ? { guestSessionRoomId: 'session-b', guestState: state } : {}) });
  const publisher = {
    identity: () => ({ deviceId: 1, name: 'box-a' }),
    fetchRoster: async () => ({ agents: [{ device_id: 1, name: 'box-a' }, { device_id: 2, name: 'box-b' }],
      conversations: [{ id: 'convo-b', title: '[bb] Fixture', agent_device_id: local ? 1 : 2 }] }),
    fetchSnapshot: async () => ({ conversations: [{ id: 'room-a', participants: [1, 2, 3] }], agents: [{ device_id: 2, name: peerName }, { device_id: 3, name: 'box-c' }] }),
    fetchMessages: async () => ({ events: [] }),
    publishText: record('publish'), upsertConvo: record('upsert'),
  };
  const invite = (route, result) => async (...args) => { sent.push({ route, args }); return result; };
  const handlers = createAgentChatHandlers({ sessions, rooms, publisher, redact: useDefaultRedactor ? undefined : redactor,
    journalConvoIdFor: (s) => s.convoId, pendingPeerFor: () => 2,
    invites: { invite: invite('invite', { kind: 'accepted' }), inviteLocal: invite('inviteLocal', { kind: 'accepted' }),
      join: invite('join', { kind: 'accepted' }), answer: record('answer'), answerAwait: invite('answerAwait', { kind: 'answered' }), leave: invite('leave', { kind: 'left' }) },
    deliverLocalInvite: record('localInvite'), routeLocalRoomMessage: record('localMessage'), localAnswer: record('localAnswer'),
    publishSessionNotice: record('notice'), publishMuteCard: record('muteCard'), retireMuteCard: record('retireCard'),
  });
  return { handlers, sent, rooms, session, publisher };
}
const roomCases = [
  ['remote message', 'chatSend', { message: SECRET }, {}],
  ['local message', 'chatSend', { message: SECRET }, { local: true }],
  ['remote opening', 'chatStart', { target_convo_id: 'convo-b', justification: 'Discuss', message: SECRET }, { known: false }],
  ['local opening', 'chatStart', { target_convo_id: 'convo-b', justification: SECRET, topic: SECRET, message: SECRET }, { local: true, known: false }],
  ['person opening', 'chatStart', { person: 'alice', justification: SECRET, topic: SECRET, message: SECRET }, { known: false }],
  ['remote-person opening', 'chatStart', { person: 'alice@example.com', justification: SECRET, message: SECRET }, { known: false }],
  ['room topic and title', 'chatStart', { target_convo_id: 'convo-b', justification: 'Discuss', topic: SECRET, message: 'Hello' }, { known: false }],
  ['invite reason and topic', 'chatInvite', { target_convo_id: 'convo-b', justification: SECRET, topic: SECRET }, {}],
  ['join reason', 'chatJoin', { justification: SECRET }, { known: false }],
  ['refuse reason', 'chatRefuse', { reason: SECRET }, { role: 'guest', state: 'pending' }],
  ['local refuse reason', 'chatRefuse', { reason: SECRET, roomId: 'session-b' }, { local: true, state: 'pending' }],
  ['joined refusal becomes mute', 'chatRefuse', { reason: SECRET }, { role: 'guest' }],
  ['accept reason', 'chatAccept', { reason: SECRET }, { role: 'guest', state: 'pending' }],
  ['mute reason', 'chatMute', { reason: SECRET }, {}],
  ['local mute reason', 'chatMute', { reason: SECRET }, { local: true }],
  ['leave reason', 'chatLeaveDone', { reason: SECRET }, { role: 'guest' }],
  ['stored title on unmute', 'chatUnmute', {}, { title: SECRET, mute: true }],
  ['session title on send', 'chatSend', { message: 'Hello' }, { sessionTitle: SECRET }],
  ['session title on opening', 'chatStart', { target_convo_id: 'convo-b', justification: 'Discuss', message: 'Hello' }, { known: false, sessionTitle: SECRET }],
];
describe('room egress', () => {
  it.each(ordinaryEscapedJsonCases)('sends $label unchanged through both room deliveries', async ({ text }) => {
    const f = roomFixture({ local: true, useDefaultRedactor: true });
    const result = await f.handlers.chatSend({ roomId: 'session-a', room_id: 'room-a', message: text });
    expect(result.status).toBe(200);
    expect(result.body.redacted).toBeUndefined();
    expect(f.sent.find(s => s.route === 'publish').args[1].body).toBe(text);
    expect(f.sent.find(s => s.route === 'localMessage').args[2]).toBe(text);
  });
  it.each(publicationRedactionCases)('redacts structured text before both room deliveries: $label', async ({ text, secrets = [STRUCTURED_SECRET], preserve = [] }) => {
    const f = roomFixture({ local: true, useDefaultRedactor: true });
    const result = await f.handlers.chatSend({ roomId: 'session-a', room_id: 'room-a', message: text });
    expect(result.status).toBe(200);
    expect(result.body.redacted).toBe(true);
    expect(result.body.note).toContain(OUTBOUND_MASKED);
    const published = f.sent.find(s => s.route === 'publish').args[1].body;
    for (const value of secrets) expect(published).not.toContain(value);
    for (const value of preserve) expect(published).toContain(value);
    if (text.startsWith('{')) expect(JSON.parse(published).next).toBe('outer ordinary');
    expect(f.sent.find(s => s.route === 'localMessage').args[2]).toBe(published);
  });
  it.each([false, true])('sends ordinary session prose unchanged with the default policy (local=%s)', async (local) => {
    const f = roomFixture({ local, useDefaultRedactor: true });
    const message = 'Next session: 14:30 to 15:30 UTC';
    const result = await f.handlers.chatSend({ roomId: 'session-a', room_id: 'room-a', message });
    expect(result.status).toBe(200);
    expect(result.body.redacted).toBeUndefined();
    expect(f.sent.find((s) => s.route === 'publish').args[1].body).toBe(message);
    if (local) expect(f.sent.find((s) => s.route === 'localMessage').args[2]).toBe(message);
  });
  it('tells the sender when a session UUID is masked', async () => {
    const f = roomFixture({ useDefaultRedactor: true });
    const uuid = '12345678-1234-4321-8123-123456789abc';
    const result = await f.handlers.chatSend({ roomId: 'session-a', room_id: 'room-a', message: `session: ${uuid}` });
    expect(result.body.redacted).toBe(true);
    expect(result.body.note).toContain(OUTBOUND_MASKED);
    expect(JSON.stringify(f.sent)).not.toContain(uuid);
  });
  it.each([
    '"token:" "FixtureSecret99\\"fixture-tail"',
    'TOKEN=fixturetoken PASSWORD=FixtureSecret99,fixture-tail',
    '**Auth:** FixtureSecret99',
    'The value of "token:"\n"FixtureSecret99"',
    'auth: "p4ss,w0rd;x}y"',
    '**Auth:** "p4ss,w0rd;x}y"',
    '"token:"\\n"FixtureSecret99"',
    'session: |\n  "\n  FixtureSecret99',
    '**Auth:**\\n"p4ss,w0rd;x}y"',
    'auth: |\n  "p4ss,w0rd;x}y"\nnext: ordinary',
    'auth: |\n  "p4ss,\n  w0rd123"\nnext: ordinary',
    `session: |\n  "p4ss,\n${' '.repeat(200)}w0rd123"\nnext: ordinary`,
    `session: >\n${' '.repeat(200)}"p4ss,\n${'\n'.repeat(200)}${' '.repeat(200)}w0rd123"\nnext: ordinary`,
    'session: |\n  "p4ss,\n\u00a0\n  w0rd123"\nnext: ordinary',
    'auth: CORP\\svc:FixtureSecret99',
    'tool --session=p4ss,FixtureSecret99',
    'tool --auth p4ss;FixtureSecret99',
    'tool --cookie=p4ss}FixtureSecret99',
    JSON.stringify({ body: 'tool --session=p4ss,FixtureSecret99', next: 'ordinary' }),
    JSON.stringify({ body: JSON.stringify({ body: 'tool --auth=p4ss,ab\tFixtureSecret99', next: 'ordinary' }), next: 'ordinary' }),
    "auth: 'CORP\\svc:FixtureSecret99'",
    "run --auth 'CORP\\svc:FixtureSecret99'",
    JSON.stringify({ body: "run --auth 'CORP\\svc:FixtureSecret99'", next: 'ordinary' }),
    JSON.stringify({ auth: 'FixtureSecret99\nfixture-tail', next: 'ordinary' }),
    JSON.stringify({ body: 'tool --session="FixtureSecret99,fixture-tail"', next: 'ordinary' }),
    JSON.stringify({ body: 'tool --password=FixtureSecret99', next: 'ordinary' }),
    JSON.stringify({ body: 'tool --session=FixtureSecret99\nfixture-tail', next: 'ordinary' }),
    JSON.stringify({ body: 'tool --session=note\nFixtureSecret99', next: 'ordinary' }),
    JSON.stringify({ body: JSON.stringify({ body: 'tool --session=FixtureSecret99\nfixture-tail', next: 'ordinary' }), next: 'ordinary' }),
    JSON.stringify({ body: JSON.stringify({ body: "tool --session='ab\nFixtureSecret99'", next: 'ordinary' }), next: 'ordinary' }),
    JSON.stringify({ body: '"token:" note\tFixtureSecret99', next: 'ordinary' }),
  ])('masks complete credentials before both room deliveries: %s', async (message) => {
    const f = roomFixture({ local: true, useDefaultRedactor: true });
    const result = await f.handlers.chatSend({ roomId: 'session-a', room_id: 'room-a', message });
    expect(result.status).toBe(200);
    expect(result.body.redacted).toBe(true);
    expect(result.body.note).toContain(OUTBOUND_MASKED);
    const published = f.sent.find((s) => s.route === 'publish').args[1].body;
    expect(published).not.toMatch(/FixtureSecret99|fixture-tail|p4ss|w0rd|x\}y/);
    expect(f.sent.find((s) => s.route === 'localMessage').args[2]).toBe(published);
  });
  it.each(roomCases)('masks %s and tells the caller', async (_label, method, args, options) => {
    const f = roomFixture(options);
    if (options.mute) f.rooms.setMuted('room-a', 'session-a', true);
    const result = await f.handlers[method]({ roomId: 'session-a', room_id: 'room-a', ...args });
    masked(result, f.sent);
    if (method === 'chatSend' && options.local) {
      expect(f.sent.find((s) => s.route === 'publish').args[1].body).toBe(f.sent.find((s) => s.route === 'localMessage').args[2]);
    }
  });
  it.each(roomCases)('sends nothing when redaction fails for %s', async (_label, method, args, options) => {
    const f = roomFixture({ ...options, redactor: broken });
    if (options.mute) f.rooms.setMuted('room-a', 'session-a', true);
    blocked(await f.handlers[method]({ roomId: 'session-a', room_id: 'room-a', ...args }), f.sent);
    if (method === 'chatMute') expect(f.rooms.isMuted('room-a', 'session-a')).toBe(false);
  });
  it.each([false, true])('scrubs opening messages when a room is reused (local=%s)', async (local) => {
    const f = roomFixture({ local });
    f.rooms.record('room-a', { peerDeviceId: local ? 1 : 2, targetConvoId: 'convo-b' });
    masked(await f.handlers.chatStart({ roomId: 'session-a', target_convo_id: 'convo-b', message: SECRET, justification: 'Discuss' }), f.sent);
    expect(f.sent.some((s) => s.route === 'upsert')).toBe(false);
  });
  it.each([
    ['chatSend', false], ['chatSend', true], ['chatStart', false], ['chatStart', true],
  ])('rechecks send permission after looking up peer mutes for %s (local=%s)', async (method, local) => {
    const f = roomFixture({ local });
    f.rooms.record('room-a', { peerDeviceId: local ? 1 : 2, targetConvoId: 'convo-b' });
    f.rooms.setPeerMuted('room-a', true, { who: 'box-b', reason: 'Busy' });
    const fetch = f.publisher.fetchSnapshot;
    f.publisher.fetchSnapshot = async () => {
      f.rooms.setState('room-a', 'left');
      return fetch();
    };
    const result = await f.handlers[method]({ roomId: 'session-a', room_id: 'room-a', target_convo_id: 'convo-b', message: 'Hello', justification: 'Discuss' });
    expect(result.status).toBe(409);
    expect(f.sent).toEqual([]);
  });
  it.each([false, true])('checks old peer mute reasons before sending (failure=%s)', async (fail) => {
    const f = roomFixture({ redactor: fail ? (v) => v === SECRET ? broken() : v : redact() });
    f.rooms.setPeerMuted('room-a', true, { who: 'box-b', reason: SECRET });
    const result = await f.handlers.chatSend({ roomId: 'session-a', room_id: 'room-a', message: 'Hello' });
    if (fail) blocked(result, f.sent);
    else {
      masked(result, result.body.note);
      expect(result.body.note).toContain('box-b');
    }
  });
  it.each([false, true])('checks a saved mute reason before automatic leave (failure=%s)', async (fail) => {
    const f = roomFixture({ role: 'guest', redactor: fail ? broken : redact() });
    f.rooms.setMuted('room-a', 'session-a', true, { reason: SECRET });
    await f.handlers.leaveMutedRoomsOnMissionClose('session-a');
    expect(JSON.stringify(f.sent)).not.toContain(VALUE);
    if (fail) expect(f.sent).toEqual([]);
    else expect(JSON.stringify(f.sent)).toContain('[REDACTED:');
  });
  it('matches muted peers using their original names before masking display labels', async () => {
    const f = roomFixture({ peerName: SECRET });
    f.rooms.setPeerMuted('room-a', true, { who: SECRET, reason: 'Busy' });
    f.rooms.setPeerMuted('room-a', true, { who: 'box-c', reason: 'Busy' });
    const result = await f.handlers.chatSend({ roomId: 'session-a', room_id: 'room-a', message: 'Hello', wait_seconds: 60 });
    expect(result.status).toBe(200);
    expect(result.body.note).toContain('Nobody');
    expect(result.body.note).not.toContain(VALUE);
  });
  it('preflights the final field before publishing an opening or an invite', async () => {
    const f = roomFixture({ known: false, redactor: (v) => v === SECRET ? broken() : v });
    blocked(await f.handlers.chatStart({ roomId: 'session-a', target_convo_id: 'convo-b', message: 'Hello', topic: 'Hello', justification: SECRET }), f.sent);
    expect(f.rooms.list()).toEqual([]);
  });
  it('scrubs a multiline secret before truncating a topic', async () => {
    const pem = `-----BEGIN PRIVATE KEY-----\n${VALUE.repeat(30)}\n-----END PRIVATE KEY-----`;
    const f = roomFixture({ known: false });
    masked(await f.handlers.chatStart({ roomId: 'session-a', target_convo_id: 'convo-b', message: 'Hello', justification: 'Discuss', topic: pem }), f.sent);
  });
});

function trackerFixture(redactor = redact()) {
  const sent = [];
  const write = (route, data = {}) => async (...args) => { sent.push({ route, args }); return ok(data); };
  const session = { roomId: 'session-a', missionId: 'ms_a', alive: true, coordinator: true };
  const sessions = new Map([['session-a', session]]);
  const common = { sessions, journalConvoIdFor: () => 'convo-a', redact: redactor };
  const sharing = createSharingHandlers({ ...common, resolveMission: async () => ({ id: 'ms_a' }), client: {
    lookup: async () => ok({ kind: 'mission', id: 'ms_a' }),
    mission: async () => ok({ mission: { owner: { name: 'alice' }, grant: { level: 'contribute' } } }),
    share: write('share'), shareProject: write('shareProject'), contribMilestone: write('milestone'), contribStatus: write('status'),
    contribItem: write('item'), itemComment: write('comment'), itemClose: write('close'), itemReopen: write('reopen'),
  } });
  const items = createItemsHandlers({ ...common, client: {
    create: write('item'), comment: write('comment'), close: write('close'), reopen: write('reopen'), handover: write('handover'),
  } });
  const missions = createMissionsHandlers({ ...common, client: {
    start: write('start'), create: write('create'), postMilestone: write('post', { mission: { num: 1 } }), update: write('update'), close: write('close'), join: write('join'),
  } });
  const projects = createProjectsHandlers({ ...common, client: {
    create: write('project-create'), update: write('project-update'), close: write('project-close'),
  } });
  return { sharing, items, missions, projects, sent };
}
const trackerCases = [
  ['sharing', 'share', { contact: 'alice', level: 'owner', brief: SECRET }],
  ['sharing', 'share', { contact: 'alice', level: 'owner', project: 1, brief: SECRET }],
  ['sharing', 'shared_post', { kind: 'progress', title: SECRET, body: SECRET }],
  ['sharing', 'shared_status', { status: SECRET }],
  ['sharing', 'shared_item_create', { kind: 'task', title: SECRET, body: SECRET, labels: [SECRET], links: [{ title: SECRET, url: 'https://example.com/fixture' }] }],
  ['sharing', 'shared_item_comment', { body: SECRET }],
  ['sharing', 'shared_item_close', { resolution: 'done', comment: SECRET }],
  ['sharing', 'shared_item_reopen', { comment: SECRET }],
  ['items', 'create', { kind: 'task', title: SECRET, body: SECRET }],
  ['items', 'comment', { body: SECRET }],
  ['items', 'close', { resolution: 'done', comment: SECRET }],
  ['items', 'reopen', { comment: SECRET }],
  ['items', 'handover', { to_convo: 'convo-b', note: SECRET }],
  ['items', 'handover', { withdraw: true, note: SECRET }],
  ['items', 'decline', { reason: SECRET }],
  ['missions', 'start', { title: SECRET, name: SECRET, body: SECRET }],
  ['missions', 'create', { title: SECRET, name: SECRET, body: SECRET }],
  ['missions', 'post', { kind: 'progress', title: SECRET, body: SECRET }],
  ['missions', 'update', { title: SECRET, name: SECRET, body: SECRET }],
  ['missions', 'status', { status: SECRET }],
  ['missions', 'close', { summary: SECRET }],
  ['projects', 'create', { title: SECRET, body: SECRET }],
  ['projects', 'update', { num: 1, title: SECRET, body: SECRET }],
  ['projects', 'status', { num: 1, status: SECRET }],
  ['projects', 'close', { num: 1, summary: SECRET }],
];
describe('shared tracker egress, including owned records that may be shared', () => {
  it.each(trackerCases)('masks %s/%s', async (group, method, args) => {
    const f = trackerFixture();
    masked(await f[group][method]({ roomId: 'session-a', shared_by: 'alice', ...(args.project ? {} : { mission: 1 }), id: 'it_a', ...args }), f.sent);
  });
  it.each(trackerCases)('blocks %s/%s on redactor failure', async (group, method, args) => {
    const f = trackerFixture(broken);
    blocked(await f[group][method]({ roomId: 'session-a', shared_by: 'alice', ...(args.project ? {} : { mission: 1 }), id: 'it_a', ...args }), f.sent);
  });
});

describe('session-start egress', () => {
  function fixture(redactor = redact()) {
    const sent = [];
    const records = [];
    const handlers = createAgentSpawnHandlers({
      sessions: new Map([['session-a', { roomId: 'session-a' }]]), journalConvoIdFor: () => 'convo-a',
      rooms: { record: (...args) => records.push(args), isActive: () => true },
      publisher: { sendRoomOp: (frame) => {
        sent.push(frame);
        handlers.onSpawnFrame({ kind: 'spawn', event: 'pending', request_id: frame.request_id, spawn_id: 'spawn-a' });
        return true;
      } }, redact: redactor, sweepIntervalMs: 0,
    });
    return { handlers, sent, records };
  }
  it.each(['task', 'topic'])('scrubs %s before the request, first turn and linked room title', async (field) => {
    const f = fixture();
    const result = await f.handlers.sessionStart({ roomId: 'session-a', device_id: 2, workdir: '/workspace', task: 'Discuss', link: true, [field]: SECRET });
    masked(result, f.sent);
    f.handlers.onSpawnFrame({ kind: 'spawn', event: 'outcome', request_id: 'spawn-a', outcome: 'started', room_id: 'room-a', child_convo_id: 'convo-b' });
    expect(f.records).toHaveLength(1);
    expect(JSON.stringify(f.records)).not.toContain(VALUE);
    expect(JSON.stringify(f.records)).toContain('[REDACTED:');
  });
  it.each(['task', 'topic'])('sends no spawn request when checking %s fails', async (field) => {
    const f = fixture((text) => text === SECRET ? broken() : text);
    blocked(await f.handlers.sessionStart({ roomId: 'session-a', device_id: 2, workdir: '/workspace', task: 'Discuss', [field]: SECRET }), f.sent);
    expect(f.records).toEqual([]);
  });
});

function foreignFixture(redactor = redact(), review = false, extraItems = {}) {
  const sent = [];
  const session = { roomId: 'session-a', alive: true };
  const store = vi.fn();
  const handlers = createForeignSessions({ redact: redactor, journalConvoIdFor: () => 'convo-a',
    items: { create: async (body) => { sent.push(body); return ok({ item: { id: 'it_a', num: 1 } }); },
      comment: async (_id, body) => { sent.push(body); return ok(); },
      close: async (_id, body) => { sent.push(body); return ok(); }, ...extraItems },
    store: { load: () => ({}), save: store }, flag: { set() {}, clear() {} },
    sendText: () => true, isOccupied: () => false,
  });
  const turn = { roomId: 'room-a', person: 'alice', role: 'guest', mission: null };
  handlers.begin(session, review ? reviewTurnFor(turn, { itemId: 'it_a', num: 1 }) : turn);
  return { handlers, session, sent, store };
}
const foreignCases = [
  ['raiseNotice', { title: SECRET, text: SECRET }],
  ['postReview', { asking: SECRET, related: SECRET, actions: [{ label: SECRET, does: SECRET }] }],
  ['requestAction', { tool_name: 'Bash', tool_input: { command: 'pwd' }, why: SECRET }],
];
describe('foreign notices, reviews and requests', () => {
  it('records a missed review if saved-notice redaction fails after the turn ends', async () => {
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const f = foreignFixture(broken, true, { get: async (id) => id === 'it_a' ? pending
      : ok({ item: { id: 'it_b', num: 2, title: 'Fixture', private: true, state: 'open' } }) });
    const result = f.handlers.postReview(f.session, { duplicate_of: 'it_b' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    f.handlers.end(f.session);
    release(ok({ item: { id: 'it_a', num: 1, title: SECRET, body: 'Fixture' } }));
    expect((await result).status).toBe(503);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.sent).toEqual([expect.objectContaining({ body: REVIEW_MISSING_COMMENT })]);
  });
  it.each(foreignCases)('masks %s', async (method, args) => {
    const f = foreignFixture(redact(), method === 'postReview');
    masked(await f.handlers[method](f.session, args), f.sent);
  });
  it.each(foreignCases)('blocks %s on redactor failure', async (method, args) => {
    const f = foreignFixture(broken, method === 'postReview');
    blocked(await f.handlers[method](f.session, args), f.sent);
    expect(f.store).not.toHaveBeenCalled();
  });
  it.each([{ command: SECRET }, { password: VALUE }, { nested: [{ authorization: VALUE }] }])('refuses to hide executable input behind an approval card: %j', async (tool_input) => {
    const f = foreignFixture();
    const result = await f.handlers.requestAction(f.session, { tool_name: 'Bash', tool_input, why: 'Check it' });
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/exact tool call contains secret text/);
    expect(result.body.note).toContain(OUTBOUND_MASKED);
    expect(f.sent).toEqual([]);
    expect(f.store).not.toHaveBeenCalled();
  });
  it.each([false, true])('scrubs both duplicate-review writes before sending either (failure=%s)', async (fail) => {
    const get = async (id) => ok({ item: id === 'it_a'
      ? { id, num: 1, title: SECRET, body: `> ${SECRET}` }
      : { id: 'it_b', num: 2, title: SECRET, private: true, state: 'open' } });
    const f = foreignFixture(fail ? broken : redact(), true, { get });
    const result = await f.handlers.postReview(f.session, { duplicate_of: 'it_b' });
    if (fail) {
      blocked(result, f.sent);
      expect(f.session.foreignTurn.review.posted).toBe(false);
    } else {
      masked(result, f.sent);
      expect(f.sent).toHaveLength(2);
    }
  });
});

const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
describe('room file metadata', () => {
  it('returns the same masked filename used by the transfer and its outcome after a restart', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'outbound-fixture-'));
    dirs.push(dir);
    const name = `${SECRET}.txt`;
    writeFileSync(path.join(dir, name), 'ordinary fixture content');
    const rooms = createAgentRooms();
    rooms.record('room-a', { role: 'owner', state: 'joined', sessionRoomId: 'session-a' });
    const client = {
      create: vi.fn(async () => ({ ok: true, body: { transfer_id: 'tr-a', chunk_bytes: 1024, chunks: 1, item_id: 'it_a' } })),
      status: vi.fn(async () => ({ ok: true, body: { phase: 'open', upload: 'uploading', received: [] } })),
      putChunk: vi.fn(async () => ({ ok: true })), complete: vi.fn(async () => ({ ok: true })),
    };
    const stateFile = path.join(dir, 'state.json');
    const onCreated = vi.fn();
    const sender = createTransferSender({ client, stateFile, onCreated, chunkBytes: 1024, scan: async () => ({ verdict: 'clean', findings: [] }) });
    const handler = createSendAttachmentHandler({ sessions: new Map([['session-a', { workdir: dir }]]), rooms,
      journalConvoIdFor: () => 'convo-a', sender });
    const result = await handler({ roomId: 'session-a', chat_room_id: 'room-a', path: name, caption: SECRET });
    await sender.idle();
    expect(result.status).toBe(200);
    expect(client.create.mock.calls[0][0].name).toBe(result.body.name);
    expect(onCreated.mock.calls[0][0].name).toBe(result.body.name);
    const notify = vi.fn();
    const restarted = createTransferSender({ client, stateFile, notify });
    restarted.onFrame({ kind: 'transfer', transfer_id: 'tr-a', event: 'declined' });
    expect(notify.mock.calls[0][0].name).toBe(result.body.name);
    expect(notify.mock.calls[0][0].text).toContain('declined');
  });
  async function fileFixture(redactor, name, caption) {
    const dir = mkdtempSync(path.join(tmpdir(), 'outbound-fixture-'));
    dirs.push(dir);
    writeFileSync(path.join(dir, name), 'ordinary fixture content');
    const rooms = createAgentRooms();
    rooms.record('room-a', { role: 'owner', state: 'joined', sessionRoomId: 'session-a' });
    const start = vi.fn();
    const handler = createSendAttachmentHandler({ sessions: new Map([['session-a', { workdir: dir }]]), rooms,
      journalConvoIdFor: () => 'convo-a', sender: { start }, redact: redactor });
    const result = await handler({ roomId: 'session-a', chat_room_id: 'room-a', path: name, caption });
    return { result, start, dir };
  }
  it.each([['name', `${SECRET}.txt`, 'Fixture file'], ['caption', 'fixture.txt', SECRET]])('masks the %s before a background transfer is queued', async (_field, name, caption) => {
    const { result, start, dir } = await fileFixture(redact(), name, caption);
    const job = start.mock.calls[0][0];
    masked(result, { name: job.name, caption: job.caption });
    expect(job.absPath).toBe(realpathSync.native(path.join(dir, name)));
    expect(job.contentType).toBe('text/plain');
  });
  it.each([['name', `${SECRET}.txt`, undefined], ['caption', 'fixture.txt', SECRET]])('queues nothing when %s redaction fails', async (_field, name, caption) => {
    const { result, start } = await fileFixture(broken, name, caption);
    blocked(result, start.mock.calls);
  });
});

describe('outbound guard policy', () => {
  it('uses configured operator rules, not just the baseline', async () => {
    const handler = vi.fn(async () => ({ status: 200, body: {} }));
    const h = protectOutboundHandlers({ send: handler }, { send: ['text'] }, { redact: createPublishRedactor({
      env: {}, configPath: '/fixture-policy', readFileSyncFn: () => 'patterns:\n  - name: fixture\n    regex: fixture-only-value\n',
    }) });
    masked(await h.send({ text: VALUE }), handler.mock.calls);
  });
  it('blocks a broken configured policy and never calls the handler', async () => {
    const handler = vi.fn();
    const h = protectOutboundHandlers({ send: handler }, { send: ['text'] }, { redact: createPublishRedactor({
      env: {}, configPath: '/fixture-policy', readFileSyncFn: () => { throw new Error(VALUE); }, log: { error() {} },
    }) });
    blocked(await h.send({ text: 'Hello' }), handler.mock.calls);
  });
  it.each([() => null, () => Promise.resolve('safe'), () => '{invalid JSON'])('blocks unusable structured redactor output', async (redactor) => {
    const handler = vi.fn();
    const h = protectOutboundHandlers({ send: handler }, { send: ['input'] }, { redact: redactor });
    blocked(await h.send({ input: { message: 'Hello' } }), handler.mock.calls);
  });
  it.each([VALUE, { a: 'hello', b: 'world' }])('explains oversized text without blaming the policy: %j', async (text) => {
    const handler = vi.fn();
    const h = protectOutboundHandlers({ send: handler }, { send: ['text'] }, { redact: createPublishRedactor({
      env: { MATRON_REDACT_OVERSIZE_POLICY: 'skip' }, throwOnOversize: true, maxOperatorPatternBytes: 8,
      configPath: '/fixture-policy', readFileSyncFn: () => 'patterns:\n  - name: fixture\n    regex: fixture-only-value\n',
    }) });
    expect(await h.send({ text })).toEqual({ status: 413, body: { error: OUTBOUND_TOO_LONG } });
    expect(handler).not.toHaveBeenCalled();
  });
  it('leaves harmless text, ids and the input object unchanged', async () => {
    const handler = vi.fn(async () => ({ status: 200, body: { ok: true } }));
    const h = protectOutboundHandlers({ send: handler }, { send: ['text'] }, { redact: redact() });
    const input = { text: 'Hello, world.', room_id: SECRET };
    expect(await h.send(input)).toEqual({ status: 200, body: { ok: true } });
    expect(handler.mock.calls[0][0]).toEqual(input);
    expect(input).toEqual({ text: 'Hello, world.', room_id: SECRET });
  });
  it('runs one JSON redaction pass for a deeply nested field', async () => {
    let input = { password: VALUE };
    for (let n = 0; n < 100; n++) input = { child: input };
    const jsonPasses = [];
    const policy = redact();
    const h = protectOutboundHandlers({ send: async (data) => ({ status: 200, body: data }) }, { send: ['input'] }, {
      redact: (text) => { if (text.startsWith('{')) jsonPasses.push(text); return policy(text); },
    });
    const result = await h.send({ input });
    expect(result.status).toBe(200);
    expect(jsonPasses).toHaveLength(1);
    expect(JSON.stringify(result.body.input)).not.toContain(VALUE);
  });
  it('keeps masking notices separate for concurrent calls', async () => {
    const releases = [];
    const handler = async () => { await new Promise((resolve) => releases.push(resolve)); return { status: 200, body: {} }; };
    const h = protectOutboundHandlers({ send: handler }, { send: ['text'] }, { redact: redact() });
    const hidden = h.send({ text: SECRET });
    const plain = h.send({ text: 'Hello' });
    releases.reverse().forEach((resolve) => resolve());
    expect((await hidden).body.redacted).toBe(true);
    expect((await plain).body.redacted).toBeUndefined();
  });
});


describe('saved room metadata on delivery', () => {
  it.each(['title', 'topic'])('scrubs the saved %s before any notice or injected turn uses it', (field) => {
    const guard = createRoomMetadataGuard({ redact: redact() });
    const room = { [field]: SECRET };
    const result = guard(room, 'Hello');
    expect(result.title).toContain('[REDACTED:');
    expect(result.title).not.toContain(VALUE);
    expect(result.body).toContain(OUTBOUND_MASKED);
    expect(room[field]).toBe(SECRET);
  });
  it('withholds the message and its saved title when redaction fails', () => {
    const guard = createRoomMetadataGuard({ redact: broken });
    expect(guard({ title: SECRET }, 'Hello')).toEqual({ title: null, body: ROOM_METADATA_BLOCKED, blocked: true });
  });
});
