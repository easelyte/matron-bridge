// The tracker link check waits before a room message goes out, and an invite
// into a room waits for the roster. The call still belongs to the turn that made the call (lib/agent-chat.js callTurn).
import { describe, it, expect } from 'vitest';
import { createAgentChatHandlers } from '../lib/agent-chat.js';
import { createAgentRooms } from '../lib/agent-rooms.js';
import { beginTurn, endTurn, userMessageCause } from '../lib/turn-cause.js';

const KEY = '!session';
const CONVO = 'convo-1';

function setup() {
  const sent = [];
  const invited = [];
  const rooms = createAgentRooms({ log: { warn: () => {} } });
  const session = { busy: false, alive: true, convoId: CONVO };
  let passLinks;
  const linksPassed = new Promise((resolve) => { passLinks = () => resolve({ ok: true }); });
  const handlers = createAgentChatHandlers({
    sessions: new Map([[KEY, session]]),
    rooms,
    publisher: {
      identity: () => ({ deviceId: 1, name: 'box-a' }),
      fetchRoster: async () => ({ agents: [{ device_id: 7, name: 'box-b' }], conversations: [{ id: 'convo-remote', title: 'Remote', agent_device_id: 7 }] }),
      upsertConvo: () => {},
      publishText: (convoId, payload, options) => sent.push({ convoId, options }),
    },
    invites: { invite: async (args) => { invited.push(args); return { kind: 'accepted', peerDeviceId: 7 }; } },
    journalConvoIdFor: (s) => s.convoId,
    checkRoomLinks: () => linksPassed,
    log: { warn: () => {} },
  });
  // Request 5 makes the call; request 9 starts a turn during the link check.
  async function callDuringTurnChange(name, data) {
    beginTurn(session, [userMessageCause(CONVO, 5)]);
    const calling = handlers[name]({ roomId: KEY, ...data });
    endTurn(session);
    beginTurn(session, [userMessageCause(CONVO, 9)]);
    passLinks();
    return calling;
  }
  return { rooms, sent, invited, callDuringTurnChange };
}

const refs = (list) => list.map((x) => x.ref);

describe('a room call belongs to the turn that made it, though it has to wait', () => {
  it('agent_chat_send', async () => {
    const f = setup();
    f.rooms.record('room-1', { role: 'owner', state: 'joined', sessionRoomId: KEY, peerDeviceId: 7 });
    const res = await f.callDuringTurnChange('chatSend', { room_id: 'room-1', message: 'any news?' });
    expect(res.status).toBe(200);
    expect(refs(f.rooms.requestsFor('room-1', KEY))).toEqual([`${CONVO}:5`]);
    expect(refs(f.sent.at(-1).options.provenance.causes)).toEqual([`${CONVO}:5`]);
  });

  it('agent_chat_start', async () => {
    const f = setup();
    const res = await f.callDuringTurnChange('chatStart', { target_convo_id: 'convo-remote', justification: 'needs their answer', message: 'hello' });
    expect(res.status).toBe(200);
    expect(refs(f.rooms.requestsFor(res.body.room_id, KEY))).toEqual([`${CONVO}:5`]);
    expect(refs(f.invited[0].causes)).toEqual([`${CONVO}:5`]);
  });

  it('agent_chat_invite', async () => {
    const f = setup();
    f.rooms.record('room-1', { role: 'owner', state: 'joined', sessionRoomId: KEY, peerDeviceId: 8 });
    const res = await f.callDuringTurnChange('chatInvite', { room_id: 'room-1', target_convo_id: 'convo-remote', justification: 'needs their answer' });
    expect(res.status).toBe(200);
    expect(refs(f.invited[0].causes)).toEqual([`${CONVO}:5`]);
  });
});
