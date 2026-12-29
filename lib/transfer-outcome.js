import { createRoomMetadataGuard } from './outbound-redaction.js';

// How a transfer ended, told to the session that sent it (lib/transfer-
// sender.js notify). An upload can outlast the idle reap, so the line goes
// through the room delivery path the receiver uses (index.js
// deliverRoomFrameTo, with the sending session's binding): the mute gate,
// busy coalescing, and the wake of a reaped conversation all apply.
//
// The journal also writes its own lines into the room (declined, delivered,
// expired, failed), but under the `journal` sender, which the input router
// never routes to a session; this is the session's only copy.

// getRoom(roomId) -> the room binding (lib/agent-rooms.js) or null.
// deliverRoomFrameTo(binding, frame) -> delivers one frame to binding.sessionRoomId.
export function createTransferOutcomeNotify({ getRoom, deliverRoomFrameTo, log = console, now = Date.now, guardRoomMetadata = createRoomMetadataGuard() } = {}) {
  return function notify({ sessionKey, roomId, text } = {}) {
    const room = roomId ? getRoom(roomId) : null;
    const bound = !!room && sessionKey != null
      && (room.sessionRoomId === sessionKey || room.guestSessionRoomId === sessionKey);
    if (!bound) {
      try { log.log?.(`[transfer] no room binding for ${sessionKey || '(none)'} to tell: ${text}`); } catch { /* best effort */ }
      return false;
    }
    // The sender has already checked this local notice. If only the room's
    // stored title is unsafe, omit it so the known outcome still reaches a
    // sleeping sender through the normal mute and wake gates.
    const metadata = guardRoomMetadata(room, text);
    const binding = metadata.blocked ? { ...room, title: null, topic: null } : room;
    if (metadata.blocked) text += '\nRoom title withheld: secret redaction is unavailable.';
    deliverRoomFrameTo({ ...binding, sessionRoomId: sessionKey }, {
      convo_id: roomId, type: 'text', sender: 'bridge', payload: { body: text }, ts: now(),
    });
    return true;
  };
}
