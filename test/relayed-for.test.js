import { readFileSync, readdirSync } from 'node:fs';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  beginTurn, endTurn, causesForAsk, replyTurnCauses, isUsersOwn, inTurnNotUsersOwn, mergeCauses, queueCauses, tagCauses,
  userMessageCause, roomMessageCause, roomIdemCause, plainCause, CAUSE_KINDS,
  causeRoomId, causeRoomIds, turnRequestRefs, replyRelayedFor, RELAYED_FOR_MAX, RELAYED_AWAIT_MS, RELAYED_FOLLOW_UP_MS,
} from '../lib/turn-cause.js';
import { createAgentRooms } from '../lib/agent-rooms.js';
import { createAgentChatHandlers } from '../lib/agent-chat.js';
import { createAgentSpawnHandlers } from '../lib/agent-spawn.js';

// A relayed answer is tagged with the user's request it answers
// (`payload.relayed_for`) so a client can show it there. The tag is for
// display only: these tests pin what it holds, and that it never becomes a
// cause or reaches anything that decides what a turn may do.

const CONVO = 'convo-sess';
const KEY = '!sess';
const HOUR = 60 * 60 * 1000;
// One remembered request: the ref and when the user's message came.
const q = (ref, at = Date.now()) => ({ ref, at });
const refsOf = (list) => list.map((x) => x.ref);

afterEach(() => { vi.useRealTimers(); });

describe('causeRoomId', () => {
  it('reads the room out of every shape of room cause', () => {
    expect(causeRoomId(roomMessageCause('r1'))).toBe('r1');
    expect(causeRoomId(roomMessageCause('r1', 7))).toBe('r1');
    expect(causeRoomId(roomMessageCause('r1', 7, 9))).toBe('r1');
    expect(causeRoomId(roomIdemCause('r1', 'abcdefgh-1234'))).toBe('r1');
  });

  it('is null for any other cause', () => {
    expect(causeRoomId(userMessageCause(CONVO, 5))).toBeNull();
    expect(causeRoomId(plainCause('reminder'))).toBeNull();
    expect(causeRoomId({ kind: 'room_message' })).toBeNull();
    expect(causeRoomId(null)).toBeNull();
    expect(causeRoomIds([roomMessageCause('r1', 1), roomMessageCause('r2', 2), roomMessageCause('r1', 3)])).toEqual(['r1', 'r2']);
  });
});

describe('turnRequestRefs', () => {
  it('is the user messages that started the turn, with when they came', () => {
    const a = userMessageCause(CONVO, 5);
    const b = userMessageCause(CONVO, 6);
    expect(turnRequestRefs([a, b], { convoId: CONVO })).toEqual([{ ref: `${CONVO}:5`, at: a.at }, { ref: `${CONVO}:6`, at: b.at }]);
  });

  it('adds what was asked of a room whose message started the turn, keeping its time', () => {
    const requestsFor = (id) => (id === 'r1' ? [q(`${CONVO}:5`, 1000)] : []);
    expect(turnRequestRefs([roomMessageCause('r1', 7)], { convoId: CONVO, requestsFor })).toEqual([{ ref: `${CONVO}:5`, at: 1000 }]);
    expect(turnRequestRefs([roomMessageCause('r2', 7)], { convoId: CONVO, requestsFor })).toEqual([]);
  });

  it('has nothing for a turn no request had a hand in', () => {
    expect(turnRequestRefs([plainCause('reminder')], { convoId: CONVO })).toEqual([]);
    expect(turnRequestRefs(null, { convoId: CONVO })).toEqual([]);
    expect(turnRequestRefs([userMessageCause(CONVO, 5)], {})).toEqual([]);
  });

  it('drops refs of another conversation and anything that is not a request', () => {
    const requestsFor = () => [q('other:9'), q('not a ref'), 42, `${CONVO}:7`, q(`${CONVO}:0`), { ref: `${CONVO}:6` }, q(`${CONVO}:8`)];
    expect(refsOf(turnRequestRefs([userMessageCause('other', 5), roomMessageCause('r1', 1)], { convoId: CONVO, requestsFor }))).toEqual([`${CONVO}:8`]);
  });

  it('keeps the newest when there are too many', () => {
    const many = Array.from({ length: RELAYED_FOR_MAX + 3 }, (_, i) => q(`${CONVO}:${i + 1}`));
    const got = turnRequestRefs([roomMessageCause('r1', 1)], { convoId: CONVO, requestsFor: () => many });
    expect(got).toHaveLength(RELAYED_FOR_MAX);
    expect(got.at(-1).ref).toBe(`${CONVO}:${RELAYED_FOR_MAX + 3}`);
  });

  it('newest means by the user message\'s time: the turn\'s own new request is never the one cut', () => {
    const now = Date.now();
    const older = Array.from({ length: RELAYED_FOR_MAX }, (_, i) => q(`${CONVO}:${i + 1}`, now - (RELAYED_FOR_MAX - i) * 1000));
    const mine = { ...userMessageCause(CONVO, 99), at: now };
    const got = refsOf(turnRequestRefs([mine, roomMessageCause('r1', 1)], { convoId: CONVO, requestsFor: () => older }));
    expect(got).toHaveLength(RELAYED_FOR_MAX);
    expect(got.at(-1)).toBe(`${CONVO}:99`);
    expect(got).not.toContain(`${CONVO}:1`);
    // The same when the room hands its requests back out of order.
    const shuffled = refsOf(turnRequestRefs([roomMessageCause('r1', 1)], { convoId: CONVO, requestsFor: () => [...older].reverse() }));
    expect(shuffled).toEqual(refsOf(older));
  });
});

describe('replyRelayedFor', () => {
  const opts = (map, answered = null) => ({ convoId: CONVO, requestsFor: (id) => (map[id] ?? []).map((r) => q(r)), answered });

  it('names the request a room was asked about, on a reply to that room\'s message', () => {
    const session = {};
    beginTurn(session, [roomMessageCause('r1', 7)]);
    expect(replyRelayedFor(session, opts({ r1: [`${CONVO}:5`] }))).toEqual([`${CONVO}:5`]);
  });

  it('is null when the room was asked about no request, or no room started the turn', () => {
    const session = {};
    beginTurn(session, [roomMessageCause('r1', 7)]);
    expect(replyRelayedFor(session, opts({}))).toBeNull();
    beginTurn(session, [userMessageCause(CONVO, 5)]);
    expect(replyRelayedFor(session, opts({ r1: [`${CONVO}:5`] }))).toBeNull();
    beginTurn(session, [plainCause('reminder')]);
    expect(replyRelayedFor(session, opts({ r1: [`${CONVO}:5`] }))).toBeNull();
    expect(replyRelayedFor({}, opts({ r1: [`${CONVO}:5`] }))).toBeNull();
    expect(replyRelayedFor(null, opts({}))).toBeNull();
  });

  it('does not repeat a request the turn\'s own causes already name', () => {
    const session = {};
    beginTurn(session, [userMessageCause(CONVO, 5), roomMessageCause('r1', 7)]);
    expect(replyRelayedFor(session, opts({ r1: [`${CONVO}:5`] }))).toBeNull();
    expect(replyRelayedFor(session, opts({ r1: [`${CONVO}:4`, `${CONVO}:5`] }))).toEqual([`${CONVO}:4`]);
  });

  it('a reply flushed just after its turn ended is still tagged', () => {
    const session = {};
    beginTurn(session, [roomMessageCause('r1', 7)]);
    endTurn(session);
    expect(replyRelayedFor(session, opts({ r1: [`${CONVO}:5`] }))).toEqual([`${CONVO}:5`]);
  });

  it('tells the registry which rooms answered, and only those', () => {
    const answered = vi.fn();
    const session = {};
    beginTurn(session, [roomMessageCause('r1', 7), roomMessageCause('r2', 3)]);
    replyRelayedFor(session, opts({ r1: [`${CONVO}:5`] }, answered));
    expect(answered.mock.calls).toEqual([['r1', [`${CONVO}:5`]]]);
  });

  it('a request the turn itself names is not counted as answered by the room', () => {
    // The session read the room and asked it in the user's own turn: the
    // room has said nothing about this request yet.
    const answered = vi.fn();
    const session = {};
    beginTurn(session, [userMessageCause(CONVO, 5), roomMessageCause('r1', 7)]);
    expect(replyRelayedFor(session, opts({ r1: [`${CONVO}:5`] }, answered))).toBeNull();
    expect(answered).not.toHaveBeenCalled();
    // With an older request held too, only that one is answered.
    expect(replyRelayedFor(session, opts({ r1: [`${CONVO}:3`, `${CONVO}:5`] }, answered))).toEqual([`${CONVO}:3`]);
    expect(answered.mock.calls).toEqual([['r1', [`${CONVO}:3`]]]);
  });

  it('leaves the turn exactly as it was', () => {
    const session = {};
    beginTurn(session, [roomMessageCause('r1', 7)]);
    const before = JSON.stringify(session);
    replyRelayedFor(session, opts({ r1: [`${CONVO}:5`] }, () => {}));
    turnRequestRefs(session.currentTurn.causes, opts({ r1: [`${CONVO}:5`] }));
    expect(JSON.stringify(session)).toBe(before);
  });
});

describe('the rooms registry remembers what a session asked a room about', () => {
  const make = (initial) => {
    const save = vi.fn();
    const rooms = createAgentRooms({ load: () => initial, save, log: { warn: () => {} } });
    return { rooms, save };
  };
  const joined = (rooms, id = 'r1') => rooms.record(id, { role: 'owner', state: 'joined', sessionRoomId: KEY });
  const held = (rooms, key = KEY) => refsOf(rooms.requestsFor('r1', key));

  it('remembers the requests and gives them back with their times', () => {
    const { rooms } = make();
    joined(rooms);
    expect(rooms.requestsFor('r1', KEY)).toEqual([]);
    expect(rooms.noteRequest('r1', KEY, [q('c:5', Date.now() - 1000)])).toBe(true);
    expect(rooms.requestsFor('r1', KEY)).toEqual([{ ref: 'c:5', at: expect.any(Number) }]);
  });

  it('ignores a room or session it does not know, and a request with no time', () => {
    const { rooms } = make();
    joined(rooms);
    expect(rooms.noteRequest('nope', KEY, [q('c:5')])).toBe(false);
    expect(rooms.noteRequest('r1', '!other', [q('c:5')])).toBe(false);
    expect(rooms.noteRequest('r1', KEY, ['c:5', { ref: 'c:6' }])).toBe(false);
    expect(rooms.requestsFor('r1', '!other')).toEqual([]);
    expect(rooms.requestsFor('nope', KEY)).toEqual([]);
    expect(rooms.noteAnswered('nope', KEY)).toBe(false);
    expect(rooms.requestsFor('r1', '__proto__')).toEqual([]);
  });

  it('two requests asked about before the room answers both stay', () => {
    const { rooms } = make();
    joined(rooms);
    rooms.noteRequest('r1', KEY, [q('c:5')]);
    rooms.noteRequest('r1', KEY, [q('c:8')]);
    expect(held(rooms)).toEqual(['c:5', 'c:8']);
  });

  it('a second request after an answer replaces the first', () => {
    const { rooms } = make();
    joined(rooms);
    rooms.noteRequest('r1', KEY, [q('c:10')]);
    expect(rooms.noteAnswered('r1', KEY)).toBe(true);
    expect(rooms.noteAnswered('r1', KEY)).toBe(false);
    // Still there: an answer can come in several messages.
    expect(held(rooms)).toEqual(['c:10']);
    rooms.noteRequest('r1', KEY, [q('c:20')]);
    expect(held(rooms)).toEqual(['c:20']);
  });

  it('a follow-up about an answered request does not make it wait again', () => {
    const { rooms, save } = make();
    joined(rooms);
    rooms.noteRequest('r1', KEY, [q('c:10')]);
    rooms.noteAnswered('r1', KEY);
    const writes = save.mock.calls.length;
    // The session writes back into the room while relaying: nothing changes,
    // and nothing is written.
    for (let i = 0; i < 6; i++) expect(rooms.noteRequest('r1', KEY, rooms.requestsFor('r1', KEY))).toBe(false);
    expect(save.mock.calls.length).toBe(writes);
    // So the next request still replaces it instead of joining it.
    rooms.noteRequest('r1', KEY, [q('c:20')]);
    expect(held(rooms)).toEqual(['c:20']);
  });

  it('a message about no request clears answered requests and leaves waiting ones', () => {
    const { rooms } = make();
    joined(rooms);
    rooms.noteRequest('r1', KEY, [q('c:5')]);
    expect(rooms.noteRequest('r1', KEY, [])).toBe(false);
    expect(held(rooms)).toEqual(['c:5']);
    rooms.noteAnswered('r1', KEY);
    expect(rooms.noteRequest('r1', KEY, [])).toBe(true);
    expect(held(rooms)).toEqual([]);
    expect(rooms.noteRequest('r1', KEY, [])).toBe(false);
  });

  it('an answered request stops counting a few hours after the user\'s message', () => {
    vi.useFakeTimers();
    const { rooms } = make();
    joined(rooms);
    rooms.noteRequest('r1', KEY, [q('c:5')]);
    rooms.noteAnswered('r1', KEY);
    vi.advanceTimersByTime(RELAYED_FOLLOW_UP_MS - 1000);
    expect(held(rooms)).toEqual(['c:5']);
    vi.advanceTimersByTime(2000);
    expect(held(rooms)).toEqual([]);
  });

  it('a request still waiting counts for longer, then stops too', () => {
    vi.useFakeTimers();
    const { rooms } = make();
    joined(rooms);
    rooms.noteRequest('r1', KEY, [q('c:5')]);
    vi.advanceTimersByTime(RELAYED_FOLLOW_UP_MS + HOUR);
    expect(held(rooms)).toEqual(['c:5']);
    rooms.noteRequest('r1', KEY, [q('c:6')]);
    vi.advanceTimersByTime(RELAYED_AWAIT_MS + 1000);
    expect(held(rooms)).toEqual([]);
  });

  it('a late answer still gets its follow-up time, counted from the answer', () => {
    vi.useFakeTimers();
    const { rooms } = make();
    joined(rooms);
    rooms.noteRequest('r1', KEY, [q('c:5')]);
    // The room first answers after longer than the follow-up time.
    vi.advanceTimersByTime(RELAYED_FOLLOW_UP_MS + HOUR);
    expect(rooms.noteAnswered('r1', KEY)).toBe(true);
    // The rest of the answer, in later messages, is still for the request.
    expect(held(rooms)).toEqual(['c:5']);
    vi.advanceTimersByTime(RELAYED_FOLLOW_UP_MS - 1000);
    expect(held(rooms)).toEqual(['c:5']);
    // A later message of the answer does not start the time again.
    expect(rooms.noteAnswered('r1', KEY)).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(held(rooms)).toEqual([]);
  });

  it('an answered request saved without the time of its answer is timed from the message', () => {
    vi.useFakeTimers();
    const at = Date.now();
    const { rooms } = make({ r1: { role: 'owner', state: 'joined', sessionRoomId: KEY, askedFor: { [KEY]: [{ ref: 'c:5', at, answered: true }] } } });
    vi.advanceTimersByTime(RELAYED_FOLLOW_UP_MS - 1000);
    expect(held(rooms)).toEqual(['c:5']);
    vi.advanceTimersByTime(2000);
    expect(held(rooms)).toEqual([]);
  });

  it('writing into the room again does not restart an answered request\'s time', () => {
    vi.useFakeTimers();
    const { rooms } = make();
    joined(rooms);
    rooms.noteRequest('r1', KEY, [q('c:5')]);
    rooms.noteAnswered('r1', KEY);
    for (let h = 0; h < 5; h++) {
      vi.advanceTimersByTime(HOUR);
      rooms.noteRequest('r1', KEY, rooms.requestsFor('r1', KEY));
    }
    expect(held(rooms)).toEqual(['c:5']);
    vi.advanceTimersByTime(HOUR + 1000);
    expect(held(rooms)).toEqual([]);
  });

  it('keeps the newest when a room is asked about too many', () => {
    const { rooms } = make();
    joined(rooms);
    for (let i = 1; i <= RELAYED_FOR_MAX + 2; i++) rooms.noteRequest('r1', KEY, [q(`c:${i}`)]);
    const refs = held(rooms);
    expect(refs).toHaveLength(RELAYED_FOR_MAX);
    expect(refs[0]).toBe('c:3');
  });

  it('the two ends of a same-bridge room keep their own lists', () => {
    const { rooms } = make();
    rooms.record('r1', { role: 'owner', state: 'joined', sessionRoomId: KEY, guestSessionRoomId: '!peer', guestState: 'joined' });
    rooms.noteRequest('r1', KEY, [q('c:5')]);
    rooms.noteRequest('r1', '!peer', [q('d:2')]);
    rooms.noteAnswered('r1', KEY);
    expect(held(rooms)).toEqual(['c:5']);
    rooms.noteRequest('r1', '!peer', [q('d:3')]);
    expect(held(rooms, '!peer')).toEqual(['d:2', 'd:3']);
    rooms.noteRequest('r1', KEY, [q('c:6')]);
    expect(held(rooms)).toEqual(['c:6']);
  });

  it('survives a restart and a later re-record of the room', () => {
    const { rooms, save } = make();
    joined(rooms);
    rooms.noteRequest('r1', KEY, [q('c:5')]);
    const reloaded = make(JSON.parse(JSON.stringify(save.mock.calls.at(-1)[0]))).rooms;
    expect(held(reloaded)).toEqual(['c:5']);
    reloaded.record('r1', { peerName: 'box-b' });
    reloaded.setState('r1', 'joined');
    expect(held(reloaded)).toEqual(['c:5']);
  });
});

// The whole path through the room tools, on the real registry: the user
// asks, the session asks a room, the room answers, the session relays.
function makeChat({ local = false } = {}) {
  const sent = [];
  const invited = [];
  const rooms = createAgentRooms({ log: { warn: () => {} } });
  const session = { busy: false, alive: true, convoId: CONVO, claudeSessionId: 'ab12cd34' };
  const sessions = new Map([[KEY, session]]);
  const handlers = createAgentChatHandlers({
    sessions,
    rooms,
    publisher: {
      identity: () => ({ deviceId: 1, name: 'box-a' }),
      fetchRoster: async () => ({ agents: [{ device_id: 1, name: 'box-a' }, { device_id: 7, name: 'box-b' }], conversations: [{ id: 'convo-remote', title: 'Remote', agent_device_id: 7 }] }),
      fetchMessages: async () => ({ events: [] }),
      upsertConvo: () => {},
      publishText: (convoId, payload, options) => sent.push({ convoId, payload, options }),
    },
    invites: {
      invite: async (args) => { invited.push(args); return { kind: 'accepted', peerDeviceId: 7 }; },
      inviteLocal: async () => ({ kind: 'accepted', peerDeviceId: 1 }),
      join: async () => ({ kind: 'accepted', peerDeviceId: 7 }),
      answer: () => true,
      answerAwait: async () => ({ kind: 'answered' }),
      leave: async () => ({ kind: 'left' }),
    },
    pendingPeerFor: () => null,
    clearPendingPeer: () => {},
    journalConvoIdFor: (s) => s.convoId || null,
    serverLabel: 'a',
    deliverLocalInvite: () => {},
    localAnswer: () => {},
    routeLocalRoomMessage: () => {},
    publishSessionNotice: () => {},
    publishMuteCard: () => true,
    retireMuteCard: () => {},
    dropPendingRoomMessages: () => 0,
    log: { warn: () => {} },
  });
  if (local) rooms.record('room-1', { role: 'owner', state: 'joined', sessionRoomId: KEY, guestSessionRoomId: '!peer', guestState: 'joined' });
  else rooms.record('room-1', { role: 'owner', state: 'joined', sessionRoomId: KEY, peerDeviceId: 7 });
  const relayed = () => replyRelayedFor(session, {
    convoId: CONVO,
    requestsFor: (id) => rooms.requestsFor(id, KEY),
    answered: (id, refs) => rooms.noteAnswered(id, KEY, refs),
  });
  const send = (message, room = 'room-1') => handlers.chatSend({ roomId: KEY, room_id: room, message });
  return { handlers, rooms, session, sent, invited, relayed, send };
}

describe('a relayed answer is tagged with the request it answers', () => {
  it('asked in a room during the user\'s turn, answered in a turn the room started', async () => {
    const f = makeChat();
    beginTurn(f.session, [userMessageCause(CONVO, 5)]);
    expect((await f.send('what is the status?')).status).toBe(200);
    // The reply in the user's own turn needs no tag: its causes name the message.
    expect(f.relayed()).toBeNull();
    endTurn(f.session);

    beginTurn(f.session, [roomMessageCause('room-1', 12)]);
    expect(f.relayed()).toEqual([`${CONVO}:5`]);
    expect(replyTurnCauses(f.session)).toEqual([{ kind: 'room_message', ref: 'room:room-1@12' }]);
  });

  it('the same through a same-bridge room, whose messages are named by key', async () => {
    const f = makeChat({ local: true });
    beginTurn(f.session, [userMessageCause(CONVO, 5)]);
    await f.send('what is the status?');
    endTurn(f.session);
    beginTurn(f.session, [roomIdemCause('room-1', 'abcdefgh-1234')]);
    expect(f.relayed()).toEqual([`${CONVO}:5`]);
  });

  it('a room opened for the user\'s message with agent_chat_start', async () => {
    const f = makeChat();
    beginTurn(f.session, [userMessageCause(CONVO, 5)]);
    const res = await f.handlers.chatStart({ roomId: KEY, target_convo_id: 'convo-remote', justification: 'needs their answer', message: 'hello' });
    expect(res.status).toBe(200);
    const roomId = res.body.room_id;
    expect(roomId).toBeTruthy();
    endTurn(f.session);
    beginTurn(f.session, [roomMessageCause(roomId, 2)]);
    expect(f.relayed()).toEqual([`${CONVO}:5`]);
  });

  it('a follow-up question asked while relaying stays under the same request', async () => {
    const f = makeChat();
    beginTurn(f.session, [userMessageCause(CONVO, 5)]);
    await f.send('what is the status?');
    endTurn(f.session);
    beginTurn(f.session, [roomMessageCause('room-1', 12)]);
    expect(f.relayed()).toEqual([`${CONVO}:5`]);
    await f.send('and when will it land?');
    endTurn(f.session);
    beginTurn(f.session, [roomMessageCause('room-1', 14)]);
    expect(f.relayed()).toEqual([`${CONVO}:5`]);
  });

  it('ordinary back-and-forth after an answer does not keep the request for good', async () => {
    vi.useFakeTimers();
    const f = makeChat();
    beginTurn(f.session, [userMessageCause(CONVO, 10)]);
    await f.send('what is the status?');
    endTurn(f.session);
    // The room answers, and the two carry on: every relayed turn the
    // session writes back into the room.
    const tags = [];
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(2 * HOUR);
      beginTurn(f.session, [roomMessageCause('room-1', 12 + i)]);
      tags.push(f.relayed());
      await f.send('thanks, noted');
      endTurn(f.session);
    }
    // Inside the follow-up time, counted from the first answer, the replies
    // belong to the request; past it they are the room's own traffic.
    expect(tags.slice(0, 3)).toEqual([[`${CONVO}:10`], [`${CONVO}:10`], [`${CONVO}:10`]]);
    expect(tags.slice(3)).toEqual([null, null, null]);
    expect(f.rooms.requestsFor('room-1', KEY)).toEqual([]);
  });

  it('an interim answer does not cost the rest of a slow answer its tag', async () => {
    vi.useFakeTimers();
    const f = makeChat();
    beginTurn(f.session, [userMessageCause(CONVO, 5)]);
    await f.send('please look into this');
    endTurn(f.session);
    // Seven hours on the room says it is on it, then answers in full.
    vi.advanceTimersByTime(7 * HOUR);
    beginTurn(f.session, [roomMessageCause('room-1', 12)]);
    expect(f.relayed()).toEqual([`${CONVO}:5`]);
    endTurn(f.session);
    vi.advanceTimersByTime(HOUR);
    beginTurn(f.session, [roomMessageCause('room-1', 13)]);
    expect(f.relayed()).toEqual([`${CONVO}:5`]);
  });

  it('a send belongs to the turn that made it, not one that starts while it is out', async () => {
    const f = makeChat();
    beginTurn(f.session, [userMessageCause(CONVO, 5)]);
    const sending = f.send('what is the status?');
    // The turn is interrupted and another request starts a new one before
    // the send's lookups come back.
    endTurn(f.session);
    beginTurn(f.session, [userMessageCause(CONVO, 9)]);
    expect((await sending).status).toBe(200);
    expect(refsOf(f.rooms.requestsFor('room-1', KEY))).toEqual([`${CONVO}:5`]);
    expect(f.sent.at(-1).options.provenance.causes.map((c) => c.ref)).toEqual([`${CONVO}:5`]);
  });

  it('a send keeps the requests its turn was about, though the room they came from moves on meanwhile', async () => {
    const f = makeChat();
    f.rooms.record('room-src', { role: 'owner', state: 'joined', sessionRoomId: KEY, peerDeviceId: 7 });
    f.rooms.noteRequest('room-src', KEY, [q(`${CONVO}:1`)]);
    // A turn that room started asks a second room about the same request.
    beginTurn(f.session, [roomMessageCause('room-src', 4)]);
    const sending = f.send('can you check this part?');
    // Before the send's lookups come back, the first room is asked about
    // a newer request, which replaces the answered one.
    f.rooms.noteAnswered('room-src', KEY);
    f.rooms.noteRequest('room-src', KEY, [q(`${CONVO}:2`)]);
    expect((await sending).status).toBe(200);
    expect(refsOf(f.rooms.requestsFor('room-1', KEY))).toEqual([`${CONVO}:1`]);
  });

  it('asking a room it has just read, in the user\'s own turn, leaves the request waiting', async () => {
    const f = makeChat();
    // The user's turn reads the room's old traffic, so the room is among
    // the turn's causes, then asks it a new question.
    beginTurn(f.session, [userMessageCause(CONVO, 5), roomMessageCause('room-1', 7)]);
    await f.send('what is the status?');
    expect(f.relayed()).toBeNull();
    endTurn(f.session);
    // A second request before the room has answered either: both wait.
    beginTurn(f.session, [userMessageCause(CONVO, 6)]);
    await f.send('and one more thing');
    endTurn(f.session);
    expect(refsOf(f.rooms.requestsFor('room-1', KEY))).toEqual([`${CONVO}:5`, `${CONVO}:6`]);
    beginTurn(f.session, [roomMessageCause('room-1', 12)]);
    expect(f.relayed()).toEqual([`${CONVO}:5`, `${CONVO}:6`]);
  });

  it('a second request in the same room is tagged with itself alone', async () => {
    const f = makeChat();
    beginTurn(f.session, [userMessageCause(CONVO, 10)]);
    await f.send('what is the status?');
    endTurn(f.session);
    for (let i = 0; i < 3; i++) {
      beginTurn(f.session, [roomMessageCause('room-1', 12 + i)]);
      expect(f.relayed()).toEqual([`${CONVO}:10`]);
      await f.send('thanks, noted');
      endTurn(f.session);
    }
    beginTurn(f.session, [userMessageCause(CONVO, 20)]);
    await f.send('and what about the other thing?');
    endTurn(f.session);
    beginTurn(f.session, [roomMessageCause('room-1', 30)]);
    expect(f.relayed()).toEqual([`${CONVO}:20`]);
  });

  it('a room asked in a turn no request started is not tagged', async () => {
    const f = makeChat();
    beginTurn(f.session, [plainCause('reminder')]);
    await f.send('routine check');
    endTurn(f.session);
    beginTurn(f.session, [roomMessageCause('room-1', 12)]);
    expect(f.relayed()).toBeNull();
  });

  it('once answered, a question about nothing the user asked ends the pairing', async () => {
    const f = makeChat();
    beginTurn(f.session, [userMessageCause(CONVO, 5)]);
    await f.send('what is the status?');
    endTurn(f.session);
    beginTurn(f.session, [roomMessageCause('room-1', 12)]);
    expect(f.relayed()).toEqual([`${CONVO}:5`]);
    endTurn(f.session);
    beginTurn(f.session, [plainCause('reminder')]);
    await f.send('routine check');
    endTurn(f.session);
    beginTurn(f.session, [roomMessageCause('room-1', 15)]);
    expect(f.relayed()).toBeNull();
  });
});

// A session started for the user's message with a room to report in: the
// room was opened for that message, so what the child reports is relayed
// for it.
describe('a linked spawn\'s room is remembered for the request that asked for it', () => {
  async function spawn(causes, { before = () => {}, whileWaiting = () => {} } = {}) {
    const sent = [];
    const rooms = createAgentRooms({ log: { warn: () => {} } });
    const session = { roomId: KEY };
    before(rooms);
    beginTurn(session, causes);
    const handlers = createAgentSpawnHandlers({
      sessions: new Map([[KEY, session]]),
      publisher: { identity: () => ({ device_id: 1 }), sendRoomOp: (frame) => { sent.push(frame); return true; } },
      rooms,
      journalConvoIdFor: () => CONVO,
      notifyParent: () => {},
      targetsTimeoutMs: 20,
      pendingTimeoutMs: 20,
      log: { warn: () => {} },
    });
    const p = handlers.sessionStart({ roomId: KEY, device_id: 2, workdir: '/w', task: 'look into it', link: true });
    whileWaiting(rooms);
    handlers.onSpawnFrame({ kind: 'spawn', event: 'pending', request_id: sent[0].request_id, spawn_id: 'row-1' });
    expect((await p).status).toBe(200);
    endTurn(session);
    handlers.onSpawnFrame({ kind: 'spawn', event: 'outcome', request_id: 'row-1', outcome: 'started', room_id: 'room-9', child_convo_id: 'child-1' });
    return { rooms, session, sent };
  }

  it('the child\'s report is tagged with the user\'s message', async () => {
    const f = await spawn([userMessageCause(CONVO, 5)]);
    expect(refsOf(f.rooms.requestsFor('room-9', KEY))).toEqual([`${CONVO}:5`]);
    beginTurn(f.session, [roomMessageCause('room-9', 3)]);
    expect(replyRelayedFor(f.session, { convoId: CONVO, requestsFor: (id) => f.rooms.requestsFor(id, KEY) })).toEqual([`${CONVO}:5`]);
    expect(isUsersOwn(causesForAsk(f.session))).toBe(false);
  });

  it('the spawn keeps the request its turn was about, though the room it came from moves on while it waits', async () => {
    const f = await spawn([roomMessageCause('room-src', 4)], {
      before: (rooms) => {
        rooms.record('room-src', { role: 'owner', state: 'joined', sessionRoomId: KEY, peerDeviceId: 7 });
        rooms.noteRequest('room-src', KEY, [q(`${CONVO}:1`)]);
      },
      whileWaiting: (rooms) => {
        rooms.noteAnswered('room-src', KEY);
        rooms.noteRequest('room-src', KEY, [q(`${CONVO}:2`)]);
      },
    });
    expect(refsOf(f.rooms.requestsFor('room-9', KEY))).toEqual([`${CONVO}:1`]);
  });

  it('a spawn nothing of the user\'s asked for is not', async () => {
    const f = await spawn([plainCause('reminder')]);
    expect(f.rooms.requestsFor('room-9', KEY)).toEqual([]);
  });

  it('the spawn request itself carries the turn\'s causes and no refs field', async () => {
    const f = await spawn([roomMessageCause('room-1', 2)]);
    expect(f.sent[0].causes.map((c) => c.kind)).toEqual(['room_message']);
    expect(Object.keys(f.sent[0])).not.toContain('requestRefs');
    expect(JSON.stringify(f.sent[0])).not.toMatch(/relayed|requestRefs/);
  });
});

// The rule this field exists under: it must never be, or count as, a
// `user_message` cause. The journal lets some actions through only in a turn
// the user started, so a room's turn that read as the user's own would pass
// approvals only the user may give.
describe('relayed_for never reaches the causes or any approval check', () => {
  async function relayTurn(opts) {
    const f = makeChat(opts);
    beginTurn(f.session, [userMessageCause(CONVO, 5)]);
    await f.send('what is the status?');
    endTurn(f.session);
    f.sent.length = 0;
    beginTurn(f.session, opts?.local ? [roomIdemCause('room-1', 'abcdefgh-1234')] : [roomMessageCause('room-1', 12)]);
    expect(f.relayed()).toEqual([`${CONVO}:5`]);
    return f;
  }
  const noUserKinds = (causes) => {
    expect(Array.isArray(causes)).toBe(true);
    expect(causes.length).toBeGreaterThan(0);
    for (const c of causes) {
      expect(['user_message', 'item_reply', 'item_tap']).not.toContain(c.kind);
      expect(String(c.ref ?? '')).not.toContain(`${CONVO}:5`);
    }
  };

  it('the turn\'s causes are still the room message and nothing else', async () => {
    for (const local of [false, true]) {
      const f = await relayTurn({ local });
      expect(f.session.currentTurn.causes).toHaveLength(1);
      expect(f.session.currentTurn.causes[0].kind).toBe('room_message');
      noUserKinds(f.session.currentTurn.causes);
      noUserKinds(causesForAsk(f.session));
      noUserKinds(replyTurnCauses(f.session));
    }
  });

  it('the turn does not count as the user\'s own', async () => {
    const f = await relayTurn();
    expect(isUsersOwn(causesForAsk(f.session))).toBe(false);
    expect(inTurnNotUsersOwn(f.session)).toBe(true);
    // Nor once the turn has ended and its causes are kept for a late reply.
    endTurn(f.session);
    noUserKinds(f.session.lastTurnCauses);
    expect(isUsersOwn(f.session.lastTurnCauses)).toBe(false);
  });

  it('what the session sends into a room in that turn carries the room cause only', async () => {
    const f = await relayTurn();
    await f.send('and when will it land?');
    expect(f.sent).toHaveLength(1);
    noUserKinds(f.sent[0].options.provenance.causes);
    expect(JSON.stringify(f.sent[0].payload)).not.toContain('relayed_for');
    expect(JSON.stringify(f.sent[0])).not.toContain(`${CONVO}:5`);
  });

  it('an invite made in that turn carries the room cause only', async () => {
    const f = await relayTurn();
    const res = await f.handlers.chatStart({ roomId: KEY, target_convo_id: 'convo-remote', justification: 'needs their answer', message: 'hello' });
    expect(res.status).toBe(200);
    expect(f.invited).toHaveLength(1);
    noUserKinds(f.invited[0].causes);
    expect(JSON.stringify(f.invited[0])).not.toContain(`${CONVO}:5`);
    for (const s of f.sent) noUserKinds(s.options.provenance.causes);
  });

  it('merging, queueing and tagging causes cannot pick the refs up', async () => {
    const f = await relayTurn();
    const causes = causesForAsk(f.session);
    noUserKinds(mergeCauses([causes, causes]));
    noUserKinds(queueCauses([tagCauses([], causes)]));
  });

  it('a ref list is not a cause: the cause helpers drop it', () => {
    const refs = [`${CONVO}:5`];
    expect(mergeCauses([refs])).toBeNull();
    expect(isUsersOwn(refs)).toBe(false);
    expect(mergeCauses([[{ relayed_for: refs }]])).toBeNull();
    // No cause kind was added for it.
    expect(CAUSE_KINDS.some((k) => /relay/i.test(k))).toBe(false);
  });
});

// index.js cannot be imported, so its side of the rule is pinned by source,
// along with the rule that nothing else in the bridge reads these refs.
describe('the refs are wired to the reply event and nowhere else', () => {
  const root = new URL('../', import.meta.url);
  const read = (rel) => readFileSync(new URL(rel, root), 'utf8');
  const index = read('index.js');
  const NAMES = /relayed_for|[rR]elayedFor|requestsFor|requestRefs|noteRequest|noteRoomRequest|noteAnswered|turnRequestRefs|askedFor|causeRoomIds?\b/;

  it('only the reply flush, the room tools, the registry and the helpers mention them', () => {
    const files = ['index.js', ...readdirSync(new URL('lib/', root)).filter((f) => f.endsWith('.js')).map((f) => `lib/${f}`)];
    const users = files.filter((f) => NAMES.test(read(f))).sort();
    expect(users).toEqual(['index.js', 'lib/agent-chat.js', 'lib/agent-rooms.js', 'lib/agent-spawn.js', 'lib/turn-cause.js']);
  });

  it('index.js puts them on the reply\'s payload and passes them nowhere else', () => {
    const lines = index.split('\n').filter((l) => NAMES.test(l) && !/^\s*\/\//.test(l));
    expect(lines.map((l) => l.trim()).sort()).toEqual([
      "import { bridgeCause, beginTurn, beginOrJoinTurn, joinHeldTurn, endTurn, mergeIntoTurn, mergeCauses, causesForAsk, replyTurnCauses, replyRelayedFor, userMessageCause, itemCause, plainCause, isPeerRequest, noteInputRead, spawnOutcomeCause, carryOnCause, roomFrameCause, queueCauses, tagCauses, isUsersOwn, markOwnTurn, ownTurnMustWait, inTurnNotUsersOwn, takesUp } from './lib/turn-cause.js';",
      'answered: (roomId, refs) => agentRooms.noteAnswered(roomId, key, refs),',
      "debug('relayedForReply failed:', e?.message);",
      'flushingRelayedFor = null;',
      'flushingRelayedFor = null;',
      'flushingRelayedFor = relayedForReply(session);',
      'flushingRelayedFor = relayedForReply(session);',
      'function relayedForReply(session) {',
      'if (!notice && flushingRelayedFor) payload.relayed_for = flushingRelayedFor;',
      'let flushingRelayedFor = null;',
      'requestsFor: (roomId) => agentRooms.requestsFor(roomId, key),',
      'return replyRelayedFor(session, {',
    ].sort());
  });

  it('the room tools only read the causes to remember the request', () => {
    const chat = read('lib/agent-chat.js');
    const lines = chat.split('\n').filter((l) => NAMES.test(l) && !/^\s*\/\//.test(l)).map((l) => l.trim());
    // Never assigned to a session, a turn, a provenance or an invite.
    for (const l of lines) expect(l).not.toMatch(/provenance|currentTurn|causes\s*[:=]|invite\(/);
    expect(lines.filter((l) => l.startsWith('noteRoomRequest(')).length).toBe(4);
  });

  it('the spawn tool keeps the refs to itself: its request frame is built without them', () => {
    const spawn = read('lib/agent-spawn.js');
    const frame = spawn.slice(spawn.indexOf("op: 'spawn_request',"), spawn.indexOf('if (!publisher.sendRoomOp(frame))'));
    expect(frame.length).toBeGreaterThan(50);
    expect(frame).not.toMatch(NAMES);
    const lines = spawn.split('\n').filter((l) => NAMES.test(l) && !/^\s*\/\//.test(l));
    expect(lines).toHaveLength(5);
    // Read before the request goes out, so a later turn cannot change them.
    expect(spawn.indexOf('requestRefs = turnRequestRefs(')).toBeLessThan(spawn.indexOf("op: 'spawn_request',"));
  });

  it('the helpers build no cause and write to no turn', () => {
    const src = read('lib/turn-cause.js');
    const tail = src.slice(src.indexOf('// --- Which requests a relayed answer belongs under'));
    expect(tail.length).toBeGreaterThan(100);
    const code = tail.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(code).not.toMatch(/\bcause\(|mergeCauses|mergeIntoTurn|beginTurn|tagCauses|\.causes\s*=|currentTurn\s*=|lastTurnCauses\s*=/);
  });
});

describe('past the limit, the newest requests are the ones kept', () => {
  it('a reply marks answered only the requests it is tagged with', () => {
    const now = Date.now();
    // Two rooms hold nine requests between them; :1 is the oldest.
    const map = {
      r1: [1, 2, 3, 4, 5].map((n) => q(`${CONVO}:${n}`, now - (10 - n) * 1000)),
      r2: [6, 7, 8, 9].map((n) => q(`${CONVO}:${n}`, now - (10 - n) * 1000)),
    };
    const session = {};
    beginTurn(session, [roomMessageCause('r1', 7), roomMessageCause('r2', 3)]);
    const answered = vi.fn();
    const tagged = replyRelayedFor(session, { convoId: CONVO, requestsFor: (id) => map[id] ?? [], answered });
    expect(tagged).toHaveLength(RELAYED_FOR_MAX);
    expect(tagged).not.toContain(`${CONVO}:1`);
    const marked = answered.mock.calls.flatMap(([, refs]) => refs);
    expect([...marked].sort()).toEqual([...tagged].sort());
    expect(answered.mock.calls.find(([id]) => id === 'r1')[1]).toEqual([2, 3, 4, 5].map((n) => `${CONVO}:${n}`));
  });

  it('a room none of whose requests made the cut is not told it answered', () => {
    const now = Date.now();
    const map = {
      r1: [q(`${CONVO}:1`, now - 60_000)],
      r2: [2, 3, 4, 5, 6, 7, 8, 9].map((n) => q(`${CONVO}:${n}`, now - (10 - n) * 1000)),
    };
    const session = {};
    beginTurn(session, [roomMessageCause('r1', 7), roomMessageCause('r2', 3)]);
    const answered = vi.fn();
    replyRelayedFor(session, { convoId: CONVO, requestsFor: (id) => map[id] ?? [], answered });
    expect(answered.mock.calls.map(([id]) => id)).toEqual(['r2']);
  });

  it('the registry drops the oldest request, not the first one stored', () => {
    const rooms = createAgentRooms({ load: () => undefined, save: vi.fn(), log: { warn: () => {} } });
    rooms.record('r1', { role: 'owner', state: 'joined', sessionRoomId: KEY });
    const now = Date.now();
    const at = (n) => now - (20 - n) * 1000;
    rooms.noteRequest('r1', KEY, [2, 3, 4, 5, 6, 7, 8, 9].map((n) => q(`c:${n}`, at(n))));
    // An older request arrives later (relayed in from another room).
    expect(rooms.noteRequest('r1', KEY, [q('c:1', at(1))])).toBe(false);
    expect(refsOf(rooms.requestsFor('r1', KEY)).sort()).toEqual([2, 3, 4, 5, 6, 7, 8, 9].map((n) => `c:${n}`));
    // A newer one pushes out the oldest held.
    expect(rooms.noteRequest('r1', KEY, [q('c:10', at(10))])).toBe(true);
    expect(refsOf(rooms.requestsFor('r1', KEY)).sort()).toEqual([3, 4, 5, 6, 7, 8, 9, 10].map((n) => `c:${n}`).sort());
  });
});
