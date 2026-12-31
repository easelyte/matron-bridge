import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { createPublishRedactor } from '../lib/redact.js';
import { createRoomMetadataGuard, createRoomInviteGuard, ROOM_METADATA_BLOCKED, OUTBOUND_MASKED } from '../lib/outbound-redaction.js';
import { formatInviteRequestNotice, formatAutoJoinedRequest, selectJoinBacklog } from '../lib/agent-invites.js';
import { roomFrameDisposition, formatUserUnmuteAnnouncement } from '../lib/room-delivery.js';
import { createTransferOutcomeNotify } from '../lib/transfer-outcome.js';
import { createJournalInputConsumer } from '../lib/journal-input-router.js';

// Run the actual delivery functions without booting the bridge. The mocks
// stop at its external seams: notices, injected turns and journal calls.
const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function extract(name) {
  const start = source.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error(`Missing function ${name}`);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}
const value = 'fixture-only-value';
const secret = `password=${value}`;
function setup({ broken = false } = {}) {
  const session = { roomId: 'session-a', alive: true };
  const room = { title: secret, topic: secret, sessionRoomId: session.roomId };
  const redact = broken ? () => { throw new Error('policy unavailable'); } : createPublishRedactor({ env: {}, throwOnOversize: true });
  const env = {
    Date, console, OUTBOUND_MASKED, ROOM_METADATA_BLOCKED, formatUserUnmuteAnnouncement,
    roomMuteAgentLabel: () => secret, quotedField: (s) => s, routeLocalRoomMessage: vi.fn(), randomUUID: () => 'event-a',
    sessions: new Map([[session.roomId, session]]),
    journalConvoIdFor: () => 'convo-a', sleepingConvoIdFor: () => 'convo-a',
    journalPublishNotice: vi.fn(), noticeMeta: () => ({}),
    roomDelivery: { deliver: vi.fn(() => true), pendingCount: () => 0 }, roomReplyWaiters: { resolve: vi.fn() },
    maybeFlushRoomDelivery: vi.fn(), roomEchoLabel: () => null, roomFrameDisposition,
    journalResumeRoom: vi.fn(() => { env.sessions.set(session.roomId, session); return session; }),
    peopleChatRoomFrame: () => false, deliverPeopleChatFrame: vi.fn(), ROOM_WAKE_NOTICE: 'Waking', debug: vi.fn(), orphanRoomBinding: vi.fn(), replyWaiterKey: () => 'waiter',
    guardRoomMetadata: createRoomMetadataGuard({ redact }), guardRoomInvite: createRoomInviteGuard({ redact }),
    personOfSender: () => null, journalPublisher: { identity: () => ({ name: 'local' }), fetchMessages: vi.fn(async () => ({ events: [] })), publishText: vi.fn() },
    accountLock: { isLocked: () => false }, agentRooms: { get: () => room, record: vi.fn(), setState: vi.fn(), setMuted: vi.fn(), isMuted: () => false },
    resolveInviteTargetSession: () => ({ session, addressed: true }),
    sessionOccupiedForRoomDelivery: () => false, CODEX_FOREIGN_TURNS: true,
    pendingJoinRequests: new Map(), agentInvites: { onInviteFrame: vi.fn(), ack: vi.fn(), answer: vi.fn(), answerAwait: vi.fn(async () => ({ kind: 'answered' })) },
    formatInviteRequestNotice, formatAutoJoinedRequest, selectJoinBacklog, JOIN_BACKLOG_LIMIT: 20,
  };
  vm.createContext(env);
  vm.runInContext(['notifyRoomRedactionFailure', 'deliverRoomFrameTo', 'journalNotifyRoomEvent', 'journalNotifyRoomMessageRefusal', 'journalInjectInviteRequest', 'publishInviteRequestNotice', 'deliverInviteAsk', 'deliverAutoJoinedRequestHeld', 'resolveRoomMuteTap'].map(extract).join('\n'), env);
  env.deliverAutoJoinedRequest = vi.fn(async (...args) => env.deliverAutoJoinedRequestHeld(...args));
  return { env, session, room };
}

describe('saved room metadata delivery', () => {
  it('keeps a blocked Unmute card live and retries after policy recovery', () => {
    const { env, session, room } = setup({ broken: true });
    room.title = 'Fixture';
    let muted = true;
    const identity = { who: 'box-a', check: 'fixture-check' };
    env.agentRooms.isMuted = () => muted;
    env.agentRooms.muteIdentityFor = () => identity;
    env.agentRooms.setMuted.mockImplementation(() => { muted = false; });
    env.rearmPreReapHandoff = vi.fn();
    env.journalPublisher.flushCursor = vi.fn();
    vm.runInContext(extract('journalOnPromptReply'), env);
    const consumer = createJournalInputConsumer({
      isControlConvo: () => false, findSessionByConvoId: () => session,
      routePromptReply: env.journalOnPromptReply, noticeRoomMuteIgnored: vi.fn(),
    });
    env.journalInputConsumer = consumer;
    consumer.roomMuteCards.note('convo-a', { promptId: 'prompt-a', roomId: 'room-a', sessionKey: session.roomId });
    const frame = { kind: 'journal', convo_id: 'convo-a', ts: 1000 };
    consumer({ ...frame, seq: 91, sender: 'agent:box-a', type: 'prompt', payload: { kind: 'room_mute', prompt_id: 'prompt-a' } });
    const tap = { ...frame, sender: 'user:alice', type: 'prompt_reply', payload: { target_seq: 91, choice: 'unmute:room-a' } };
    consumer({ ...tap, seq: 92 });
    expect(muted).toBe(true);
    expect(env.agentRooms.setMuted).not.toHaveBeenCalled();
    expect(env.journalPublisher.publishText).not.toHaveBeenCalled();
    expect(consumer.roomMuteCards.classifyBySeq('convo-a', 91).state).toBe('live');
    expect(env.agentRooms.muteIdentityFor()).toBe(identity);
    env.guardRoomMetadata = createRoomMetadataGuard({ redact: createPublishRedactor({ env: {} }) });
    consumer({ ...tap, seq: 93 });
    expect(muted).toBe(false);
    expect(env.journalPublisher.publishText).toHaveBeenCalledOnce();
    expect(env.journalPublisher.publishText.mock.calls[0][1].body).toBe(formatUserUnmuteAnnouncement({ who: identity.who }));
    expect(consumer.roomMuteCards.classifyBySeq('convo-a', 91).state).toBe('retired');
    consumer({ ...tap, seq: 94 });
    expect(env.journalPublisher.publishText).toHaveBeenCalledOnce();
  });
  it.each([false, true])('checks the card-triggered unmute label before changing state (failure=%s)', (broken) => {
    const { env, room, session } = setup({ broken });
    room.guestSessionRoomId = 'session-b';
    room.title = 'Fixture';
    env.agentRooms.isMuted = () => true;
    env.resolveRoomMuteTap(session, { roomId: 'room-a', sessionKey: session.roomId });
    expect(JSON.stringify([env.journalPublisher.publishText.mock.calls, env.journalPublishNotice.mock.calls, env.routeLocalRoomMessage.mock.calls])).not.toContain(value);
    if (broken) {
      expect(env.agentRooms.setMuted).not.toHaveBeenCalled();
      expect(env.journalPublisher.publishText).not.toHaveBeenCalled();
      expect(env.routeLocalRoomMessage).not.toHaveBeenCalled();
    } else {
      expect(env.agentRooms.setMuted).toHaveBeenCalledWith('room-a', session.roomId, false);
      const line = env.journalPublisher.publishText.mock.calls[0][1].body;
      expect(line).toBe(formatUserUnmuteAnnouncement({ who: createPublishRedactor({ env: {} })(secret) }));
      expect(env.routeLocalRoomMessage).toHaveBeenCalledWith('room-a', session.roomId, line, 'event-a');
    }
  });
  it('reports a local error without consuming or attributing it to a peer reply', () => {
    const { env, room } = setup({ broken: true });
    env.deliverRoomFrameTo(room, { convo_id: 'room-a', sender: 'agent:peer', type: 'text', payload: { body: 'Actual peer reply' } });
    expect(env.roomReplyWaiters.resolve).not.toHaveBeenCalled();
    expect(env.journalPublishNotice).toHaveBeenCalledWith('convo-a', ROOM_METADATA_BLOCKED);
    expect(env.roomDelivery.deliver.mock.calls[0][2]).toMatchObject({ from: 'bridge', body: ROOM_METADATA_BLOCKED, roomTitle: null });
    expect(JSON.stringify(env.roomDelivery.deliver.mock.calls)).not.toContain('Actual peer reply');
  });
  it('marks only text the user typed in the room as typed', () => {
    const { env, room } = setup();
    const deliver = (sender, type) => {
      env.deliverRoomFrameTo(room, { convo_id: 'room-a', sender, type, payload: { body: 'Hello', name: 'a.txt' } });
      return env.roomDelivery.deliver.mock.calls.at(-1)[2];
    };
    expect(deliver('user:sam', 'text').typed).toBe(true);
    expect('typed' in deliver('user:sam', 'file')).toBe(false);
    expect('typed' in deliver('agent:peer', 'text')).toBe(false);
  });
  it.each([false, true])('guards lifecycle metadata (failure=%s)', (broken) => {
    const { env } = setup({ broken });
    env.journalNotifyRoomEvent('room-a', secret);
    const event = env.roomDelivery.deliver.mock.calls[0][2];
    expect(JSON.stringify(event)).not.toContain(value);
    expect(event.body).toContain(broken ? ROOM_METADATA_BLOCKED : OUTBOUND_MASKED);
    expect(event.from).toBe('bridge');
  });
  it.each([false, true])('guards the room title on a refused message (failure=%s)', (broken) => {
    const { env, session } = setup({ broken });
    env.journalNotifyRoomMessageRefusal(session, 'room-a', 'That message is too long.');
    const event = env.roomDelivery.deliver.mock.calls[0][2];
    expect(JSON.stringify(event)).not.toContain(value);
    expect(event).toMatchObject({ from: 'bridge', body: 'That message is too long.' });
  });
  it.each([false, true])('keeps muted rooms quiet on policy failure (asleep=%s)', (asleep) => {
    const { env, room } = setup({ broken: true });
    if (asleep) env.sessions.clear();
    env.agentRooms.isMuted = () => true;
    env.deliverRoomFrameTo(room, { convo_id: 'room-a', sender: 'agent:peer', type: 'text', payload: { body: 'Hello' } });
    expect(env.roomDelivery.deliver).not.toHaveBeenCalled();
    expect(env.journalResumeRoom).not.toHaveBeenCalled();
    expect(env.journalPublishNotice).not.toHaveBeenCalled();
  });
  it('leaves a dead binding even when room metadata cannot be redacted', () => {
    const { env, room } = setup({ broken: true });
    env.sessions.clear();
    env.journalResumeRoom.mockReturnValue(null);
    env.deliverRoomFrameTo(room, { convo_id: 'room-a', sender: 'agent:peer', type: 'text', payload: { body: 'Hello' } });
    expect(env.orphanRoomBinding).toHaveBeenCalledWith('room-a', room.sessionRoomId);
    expect(env.roomDelivery.deliver).not.toHaveBeenCalled();
  });
  it('wakes a sleeping sender for a safe transfer outcome when the room title is blocked', () => {
    const { env, room, session } = setup({ broken: true });
    env.sessions.clear();
    const notify = createTransferOutcomeNotify({ getRoom: () => room, deliverRoomFrameTo: env.deliverRoomFrameTo, guardRoomMetadata: env.guardRoomMetadata });
    notify({ roomId: 'room-a', sessionKey: session.roomId, text: 'Transfer declined; metadata withheld.' });
    expect(env.journalResumeRoom).toHaveBeenCalledOnce();
    const event = env.roomDelivery.deliver.mock.calls[0][2];
    expect(event.roomTitle).toBeNull();
    expect(event.body).toContain('Transfer declined');
    expect(event.body).toContain('Room title withheld');
    expect(JSON.stringify(event)).not.toContain(value);
  });
  it.each(['local', 'join', 'auto'])('scrubs %s invites before notices and injected turns', async (route) => {
    const { env } = setup();
    env.journalInjectInviteRequest({ room_id: 'room-a', event: route === 'join' ? 'join_request' : 'request', local: route === 'local', topic: secret, justification: secret, from_name: 'peer', from_device_id: 'device-a' });
    if (route === 'auto') await env.deliverAutoJoinedRequest.mock.results[0].value;
    const delivered = [env.journalPublishNotice.mock.calls, env.roomDelivery.deliver.mock.calls];
    expect(JSON.stringify(delivered)).not.toContain(value);
    expect(JSON.stringify(delivered)).toContain('[REDACTED:');
    expect(JSON.stringify(delivered)).toContain(OUTBOUND_MASKED);
    expect(env.roomDelivery.deliver).toHaveBeenCalledOnce();
  });
  it.each(['local', 'join', 'auto'])('blocks %s invites before joining or publishing their text', (route) => {
    const { env } = setup({ broken: true });
    env.journalInjectInviteRequest({ room_id: 'room-a', event: route === 'join' ? 'join_request' : 'request', local: route === 'local', topic: secret, justification: secret });
    expect(env.agentRooms.record).not.toHaveBeenCalled();
    expect(env.agentInvites.answerAwait).not.toHaveBeenCalled();
    expect(env.agentInvites.ack).not.toHaveBeenCalled();
    expect(env.deliverAutoJoinedRequest).not.toHaveBeenCalled();
    const answer = route === 'local' ? env.agentInvites.onInviteFrame : env.agentInvites.answer;
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ accept: false, reason: ROOM_METADATA_BLOCKED }));
    expect(env.journalPublishNotice).toHaveBeenCalledWith('convo-a', ROOM_METADATA_BLOCKED);
    expect(env.roomDelivery.deliver.mock.calls[0][2]).toMatchObject({ from: 'bridge', body: ROOM_METADATA_BLOCKED });
  });
});
