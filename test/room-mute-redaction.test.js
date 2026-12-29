import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { createAgentRooms } from '../lib/agent-rooms.js';
import { parseMuteAnnouncementDetail } from '../lib/room-delivery.js';

// Each action uses a fresh process and therefore a fresh redaction marker key.
function action(input) {
  const script = `
    import { readFileSync } from 'node:fs';
    import vm from 'node:vm';
    import { createAgentRooms } from './lib/agent-rooms.js';
    import { createAgentChatHandlers, roomAgentLabel } from './lib/agent-chat.js';
    import { createOutboundRedactor, createRoomMetadataGuard } from './lib/outbound-redaction.js';
    import { formatUserUnmuteAnnouncement } from './lib/room-delivery.js';
    const input = JSON.parse(readFileSync(0, 'utf8'));
    let saved = input.saved || {};
    const rooms = createAgentRooms({ load: () => saved, save: (value) => { saved = value; } });
    if (!input.saved) rooms.record('room-a', { role: 'owner', state: 'joined', title: 'Fixture',
      sessionRoomId: 'session-a', guestSessionRoomId: 'session-b', guestState: 'joined' });
    const sessionKey = input.guest ? 'session-b' : 'session-a';
    const session = { roomId: sessionKey, alive: true, claudeSessionId: input.guest ? 'bb11' : 'aa11' };
    const label = input.label || 'password=fixture-only-value';
    const bodies = [];
    const publisher = { identity: () => ({ name: label }), publishText: (_room, data) => bodies.push(data.body) };
    const base = createOutboundRedactor({ env: {} });
    const redact = (text) => {
      if (input.fail) throw new Error('fixture policy failure');
      const safe = base(text);
      return input.changed ? safe.replace('password=', '[REDACTED:changed:12345678]') : safe;
    };
    const handlers = createAgentChatHandlers({ sessions: new Map([[sessionKey, session]]), rooms,
      publisher, redact, journalConvoIdFor: () => 'convo-a' });
    let result;
    if (input.mode === 'card') {
      const source = readFileSync('index.js', 'utf8');
      const start = source.indexOf('function resolveRoomMuteTap(');
      const body = source.slice(start, source.indexOf('\\n}\\n', start) + 2);
      const context = vm.createContext({ agentRooms: rooms, journalConvoIdFor: () => 'convo-a',
        guardRoomMetadata: createRoomMetadataGuard({ redact }), roomMuteAgentLabel: () => roomAgentLabel(label, session),
        journalPublishNotice: () => {}, quotedField: (value) => value, formatUserUnmuteAnnouncement,
        randomUUID: () => 'event-a', journalPublisher: publisher, routeLocalRoomMessage: () => {}, console });
      vm.runInContext(body, context);
      context.resolveRoomMuteTap(session, { roomId: 'room-a', sessionKey });
    } else {
      result = await handlers[input.mode === 'mute' ? 'chatMute' : 'chatUnmute']({ roomId: sessionKey, room_id: 'room-a', reason: 'Fixture reason' });
    }
    process.stdout.write(JSON.stringify({ saved, bodies, result, muted: rooms.isMuted('room-a', sessionKey) }));
  `;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    input: JSON.stringify(input), encoding: 'utf8',
  }));
}

describe.each(['agent', 'card'])('%s unmute after redactor restart', (mode) => {
  it.each([false, true])('clears the same announced mute identity (guest=%s)', (guest) => {
    const first = action({ mode: 'mute', guest });
    expect(first.result.status).toBe(200);
    const second = action({ mode, guest, saved: first.saved });
    expect(second.muted).toBe(false);
    expect(second.bodies).toHaveLength(1);
    expect(JSON.stringify([first.bodies, second.bodies])).not.toContain('fixture-only-value');
    const muted = parseMuteAnnouncementDetail(first.bodies[0]);
    const unmuted = parseMuteAnnouncementDetail(second.bodies[0]);
    const peer = createAgentRooms();
    peer.record('room-a', { sessionRoomId: 'peer-a', state: 'joined', role: 'guest' });
    peer.setPeerMuted('room-a', true, muted);
    peer.setPeerMuted('room-a', false, unmuted);
    expect(peer.peerMutesFor('room-a', 'peer-a')).toEqual([]);
  });

  it.each(['failed-policy', 'changed-policy', 'changed-label', 'untrusted-marker'])('keeps the mute and sends nothing for %s', (kind) => {
    const first = action({ mode: 'mute' });
    if (kind === 'changed-label') first.saved['room-a'].mutedBy = 'password=changed-fixture-value';
    if (kind === 'untrusted-marker') delete first.saved['room-a'].mutedByCheck;
    const next = action({ mode, saved: first.saved, fail: kind === 'failed-policy', changed: kind === 'changed-policy' });
    expect(next.muted).toBe(true);
    expect(next.bodies).toEqual([]);
    if (mode === 'agent') expect(next.result.status).toBe(503);
  });

  it('still unmutes a safe legacy label without a saved checkpoint', () => {
    const first = action({ mode: 'mute', label: 'box-a' });
    delete first.saved['room-a'].mutedByCheck;
    const next = action({ mode, saved: first.saved, label: 'box-a' });
    expect(next.muted).toBe(false);
    expect(parseMuteAnnouncementDetail(next.bodies[0]).who).toBe(parseMuteAnnouncementDetail(first.bodies[0]).who);
  });
});
