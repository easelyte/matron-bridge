import { findTrackerLinks } from './tracker-link-check.js';
import { sessionMessageModel } from './message-model.js';
import { randomUUID } from 'crypto';
import { createOutboundRedactor, outboundRedaction, protectOutboundHandlers } from './outbound-redaction.js';
import { peerField, quotedField, PEER_NAME_MAX, PEER_REASON_MAX } from './peer-text.js';
import { boxLetterFor } from './box-letters.js';
import { personRef, isAddress } from './person-ref.js';
import { federatedMessageLimit, isRoomMessageRefusal, splitRoomMessage } from './room-message-limits.js';
import { sessionShortFromTitle } from './journal-title-seed.js';
import { formatMuteAnnouncement, formatUnmuteAnnouncement, formatPeerMutedSendNote, formatLeaveAnnouncement } from './room-delivery.js';
import { labelBox } from './agent-rooms.js';
import { causesForAsk, joinHeldTurn, roomMessageCause, turnRequestRefs } from './turn-cause.js';
import { humanSize } from './transfer-receiver.js';
import { formatDuration } from './timer-command.js';
import { plain } from './plain-copy.js';
import { isPeopleChatConversation } from './people-chat-bridge.js';

// Where the link check hands a handler the turn that made the call (callTurn).
const CALL_TURN = Symbol('call turn');

// Loopback handlers for the agent-chat room tools (spec: agent chat phase 3,
// "Bridge changes"; mute/reuse 2026-08-19). One factory returning all
// handlers. Session teardown does not leave rooms: they outlive the claude
// process, and index.js orphanRoomBinding leaves a binding only once its
// conversation cannot be resumed. Each handler is
// async (data) => ({status, body}) — HTTP-agnostic so they are fully
// unit-testable; index.js mounts each as a thin adapter on the loopback API
// server (the /send-attachment pattern). Room lifecycle side effects go
// through the injected invites manager (lib/agent-invites.js) and rooms
// registry (lib/agent-rooms.js); journal traffic goes through the publisher.

const ROOM_TITLE_MAX = 48;
// A room's topic as it reads in the room title: at most this many characters,
// "…" included. The invite text keeps the full topic (up to its own cap).
const ROOM_TOPIC_TITLE_MAX = 24;
const ROOM_TOPIC_SEP = ' — ';
const graphemes = typeof Intl?.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const cpLen = (s) => [...s].length;
// The longest prefix of `s` of at most `max` code points that ends on a
// grapheme boundary, so an emoji sequence (ZWJ, flags, skin tones) is never split.
function cutGraphemes(s, max) {
  const parts = graphemes ? [...graphemes.segment(s)].map((x) => x.segment) : [...s];
  let out = '';
  let n = 0;
  for (const g of parts) {
    const c = cpLen(g);
    if (n + c > max) break;
    out += g;
    n += c;
  }
  return out;
}
// `head` is "<self> ↔️ <peer>". The participants are never cut for the topic:
// the topic gets what is left of ROOM_TITLE_MAX (at most
// ROOM_TOPIC_TITLE_MAX) and always shows "…" when shortened. With no room
// for even one topic character plus "…" the title is the head alone; a head
// longer than the cap is cut as before.
export function roomTitleFor(head, topic = '') {
  const t = typeof topic === 'string' ? topic : '';
  if (!t) return cutGraphemes(head, ROOM_TITLE_MAX);
  const room = ROOM_TITLE_MAX - cpLen(head) - cpLen(ROOM_TOPIC_SEP);
  if (room < 2) return cutGraphemes(head, ROOM_TITLE_MAX);
  const limit = Math.min(ROOM_TOPIC_TITLE_MAX, room);
  const shown = cpLen(t) <= limit ? t : `${cutGraphemes(t, limit - 1).trimEnd()}…`;
  return `${head}${ROOM_TOPIC_SEP}${shown}`;
}
const WAIT_SECONDS_CAP = 60;

// The two session_state values a room convo may hold. The journal's
// conversations table CHECKs session_state IN ('running','waiting','done',
// 'archived') — 'ended', which this file used to send for a dead room, is
// not one of them, so that upsert was rejected outright and a refused or
// errored room kept whatever state it was created with. Named constants
// here so the next value change is checked against that list once.
const ROOM_STATE_LIVE = 'waiting';
const ROOM_STATE_DEAD = 'done';

// The journal's own invite-field caps (matron-journal src/ws.js
// INVITE_TOPIC_MAX_CHARS / INVITE_TEXT_MAX_CHARS). The journal REJECTS
// over-length fields with bad_request, so clamp client-side — before any
// side effect — instead of letting a long topic strand a half-created room.
// agent_sessions output bound (matches agent_roster's 30 rows).
const AGENT_SESSIONS_MAX = 30;
const AGENT_SESSIONS_TITLE_MAX = 120;

const INVITE_TOPIC_MAX_CHARS = 200;
const INVITE_TEXT_MAX_CHARS = 1000;

// The one-line epitaph for a room that never came alive, published into the
// room convo itself by chatStart. The refusal reason comes from the PEER and
// the error detail from the journal, so both go through peerField (coerce,
// flatten, cap) — a reason carrying '\n' must not be able to forge a second
// line in a message the bridge published. The reason clause is omitted
// entirely when there is no reason, rather than left dangling after a colon.
function deadRoomLine(outcome, peerName) {
  if (outcome.kind === 'refused') {
    const name = peerField(peerName, PEER_NAME_MAX);
    const why = peerField(outcome.reason, PEER_REASON_MAX);
    return `${name ? `Agent "${name}"` : 'The other agent'} refused this chat${why ? `: ${why}` : ''}`;
  }
  const detail = peerField(outcome.detail, PEER_REASON_MAX) || peerField(outcome.code, PEER_REASON_MAX) || 'unknown error';
  return `The chat could not be started: ${detail}`;
}

// How a session names ITSELF in a room announcement. The device name alone is
// ambiguous for a same-bridge room — both ends share it — so the session short
// (the same 2 chars withSessionShort puts on ordinary titles) disambiguates
// them. Exported because index.js publishes the user's-tap half of the same
// conversation (resolveRoomMuteTap) and the two lines land in one transcript:
// two implementations would eventually name the same session differently.
export function roomAgentLabel(name, session) {
  const who = name || 'an agent';
  const short = String(session?.claudeSessionId || session?.roomId || '').trim().slice(0, 2);
  return short ? `${who} [${short}]` : who;
}

// Is this device a JOINED participant of `roomId` according to the journal?
// Used when the journal answers an accept with a conflict: its detail is
// 'no pending invite' for EVERY non-invited row state (joined, refused, left,
// expired — journal ws.js agent_invite_answer), so the detail cannot tell a
// row the bridge already joined — a restart between the persisted pending
// guest binding and the awaited accept answer — from a dead invite. The
// journal has no membership-listing op (hello_ok carries none), but one
// transcript read decides: default-paging GET /convo/:id/messages is 404 for
// an agent that is neither the room's recorded owner nor a joined
// participant (authorizeAgentWrite), and a guest binding is never the owner.
// Belt and braces: a page that carries the membership convo_meta the journal
// appends on every join/leave must name this device in its NEWEST one.
//
// Not proven (null read: 404, unreachable, or a throw) reads as joined:false
// — the caller keeps its pre-probe behaviour for that case. The events come
// back with a positive so the caller's backfill is the same one read.
export async function probeJoinedRoom(publisher, roomId) {
  let res;
  try { res = await publisher.fetchMessages(roomId, { limit: 20 }); } catch { res = null; }
  if (!res || !Array.isArray(res.events)) return { joined: false, events: null };
  const self = publisher.identity?.()?.deviceId;
  if (Number.isInteger(self)) {
    let newest = null;
    for (const e of res.events) {
      if (!e || e.type !== 'convo_meta' || !Array.isArray(e.payload?.participants)) continue;
      // Pages come newest-first; `>=` lets a later array element win a tie
      // so a seq-less page still picks a deterministic entry.
      if (newest == null || (Number(e.seq) || 0) >= (Number(newest.seq) || 0)) newest = e;
    }
    if (newest && !newest.payload.participants.includes(self)) return { joined: false, events: null };
  }
  return { joined: true, events: res.events };
}

// Shared participant/state gate for room-scoped operations — exported so
// lib/send-attachment.js applies the EXACT same rules (one fix site, not
// two). Returns null when access is allowed, else an {status, body} error.
// modes:
//   'send' (default): posting into the room. Requires state 'joined', or an
//     owner whose room is still 'pending' (post-chatStart, pre-accept). An
//     owner who left, was refused, or expired may NOT keep posting — the
//     owner exemption exists only for the pending window.
//   'read': transcript read. Requires PROVEN membership: owner, joined, or
//     'left' (post-leave catch-up). A never-joined pending/refused/expired
//     binding gets the same 404 as a stranger — a speculative chatJoin
//     record must never unlock another convo's transcript.
//   'any': just the participant binding (chatMute, chatUnmute, chatLeaveDone).
export function roomAccessError(rooms, chatRoomId, sessionRoomId, { mode = 'send' } = {}) {
  if (!chatRoomId || typeof chatRoomId !== 'string') return { status: 400, body: { error: 'room_id is required' } };
  const room = rooms?.get(chatRoomId) || null;
  // The caller's OWN binding: a local (same-bridge) room binds two sessions
  // in one record, so the role/state the rules below run against must be the
  // CALLER's side, never the record's primary fields blindly.
  const binding = room ? (rooms.bindingFor ? rooms.bindingFor(chatRoomId, sessionRoomId)
    : room.sessionRoomId === sessionRoomId ? { role: room.role, state: room.state } : null) : null;
  if (!binding) return { status: 404, body: { error: `not a participant of room ${chatRoomId}` } };
  if (mode === 'send' && binding.state !== 'joined' && !(binding.role === 'owner' && binding.state === 'pending')) {
    return { status: 409, body: { error: `room ${chatRoomId} is ${binding.state} — not joined` } };
  }
  if (mode === 'read' && binding.role !== 'owner' && binding.state !== 'joined' && binding.state !== 'left') {
    return { status: 404, body: { error: `not a participant of room ${chatRoomId}` } };
  }
  return null;
}

// deps: sessions, publisher, rooms, invites,
//       awaitRoomMessage(chatRoomId, ms, sessionKey, signal) -> Promise<{from, body}|null>
//         (index.js seam fed from journalOnRoomFrame; null on timeout or abort),
//       pendingPeerFor(roomId) -> deviceId|null / clearPendingPeer(roomId)
//         (index.js pendingJoinRequests seam: who is join-requesting a room
//         this bridge OWNS — held OUTSIDE the rooms registry so a third
//         party's request can never clobber the owner's own record),
//       journalConvoIdFor(session) -> convoId|null (index.js seam; guards
//         chatJoin against binding one of this bridge's own session convos),
//       publishSessionNotice(sessionKey, text) -> void (index.js seam: a
//         plain one-line notice into that session's OWN conversation — how a
//         mute is announced to the other local member's user),
//       publishMuteCard({sessionKey, roomId, roomTitle, reason, agentName})
//         -> void (index.js publishRoomMuteCard: the 🔊 Unmute prompt card),
//       retireMuteCard(roomId, sessionKey) -> void (index.js seam onto the
//         mute-card registry; makes an outstanding card untappable),
//       dropPendingRoomMessages(sessionKey, roomId) -> count (index.js seam
//         onto roomDelivery.dropRoom: discards what this room already had
//         queued for that session, so a mute takes effect on the backlog and
//         not just on new frames),
//       serverLabel (bridge host label, e.g. '2'), log
export function createAgentChatHandlers({ sessions, publisher, rooms, invites, awaitRoomMessage = async () => null, pendingPeerFor = () => null, clearPendingPeer = () => {}, journalConvoIdFor = () => null, serverLabel = '', deliverLocalInvite = null, localAnswer = () => {}, routeLocalRoomMessage = () => {}, publishSessionNotice = () => {}, publishMuteCard = () => {}, retireMuteCard = () => {}, dropPendingRoomMessages = () => 0, personRoomState = null, codexForeign = () => false, redact = createOutboundRedactor(), notifyMessageRefusal = () => {}, checkRoomLinks = null, trackerBase = () => null, log = console } = {}) {

  // Rooms with an agent_chat_invite call still awaiting its outcome. The
  // journal's delivered/ack frames name no invitee and the waiters are keyed by
  // room, so two concurrent invites into one room could settle each other's
  // waiters. After the call returns pending_*, invites.hasUnansweredInvite()
  // keeps the room reserved until the answer frame arrives or the invite expires.
  const invitesInFlight = new Set();
  // roomId -> device ids this tool has already brought into the room.
  const invitedDevices = new Map();
  // Only oversized federated posts can need a refusal turn. A post is kept
  // under its own key, with the session KEY that sent it, so a refusal that
  // comes after a reconnect still finds the chat when its session object has
  // been replaced meanwhile. Active calls retain their watches until they
  // return. With no success receipt on the wire, late watches have a size cap.
  const MESSAGE_WATCHES_MAX = 200;
  const messageWatches = new Map();
  const lateMessageWatches = new Map();
  const unconfirmed = 'submitted for sending without delivery confirmation';

  function watchRoomMessage(convoId, idemKey, sessionKey) {
    const { promise: grace, resolve } = Promise.withResolvers();
    const timer = setTimeout(resolve, 1000);
    const replyWait = new AbortController();
    const watch = {
      convoId, grace, signal: replyWait.signal, result: null,
      finish(result) {
        if (!messageWatches.delete(idemKey)) return;
        watch.result = result;
        clearTimeout(timer);
        resolve();
        // Unhook synchronously so the next peer frame goes through delivery.
        replyWait.abort();
      },
      close() {
        clearTimeout(timer);
        replyWait.abort();
        if (!messageWatches.delete(idemKey)) return;
        lateMessageWatches.set(idemKey, { convoId, sessionKey });
        if (lateMessageWatches.size > MESSAGE_WATCHES_MAX) {
          lateMessageWatches.delete(lateMessageWatches.keys().next().value);
        }
      },
    };
    messageWatches.set(idemKey, watch);
    return watch;
  }

  function onOpError(error) {
    if (!isRoomMessageRefusal(error)) return false;
    const { convoId, idemKey, detail } = error;
    const watch = messageWatches.get(idemKey);
    if (watch?.convoId === convoId) {
      watch.finish({ status: 400, body: { error: splitRoomMessage(detail), room_id: convoId } });
      return true;
    }
    const late = lateMessageWatches.get(idemKey);
    if (!late || late.convoId !== convoId) return false;
    const session = sessions.get(late.sessionKey);
    if (!session) return false;
    lateMessageWatches.delete(idemKey);
    notifyMessageRefusal(session, convoId, splitRoomMessage(detail));
    return true;
  }

  function callerSession(data) {
    const { roomId } = data || {};
    if (!roomId || typeof roomId !== 'string') return { err: { status: 400, body: { error: 'roomId is required' } } };
    const session = sessions.get(roomId);
    if (!session) return { err: { status: 404, body: { error: `no active session for chat ${roomId}` } } };
    return { session, sessionKey: roomId };
  }

  // The caller's turn causes for an invites.invite()/join() call: read from
  // the session the bridge drives, never from the request body (the model
  // cannot claim a cause), and spread in only when there are some.
  function turnCauses(session) {
    const causes = causesForAsk(session);
    return causes ? { causes } : {};
  }

  // Who wrote a message the caller posts into a room, and in which turn: the
  // publish carries both (lib/journal-publisher.js), read from the session
  // the bridge drives, so the journal can follow an ask the message leads a
  // peer to make back to it. `causes` is passed when the caller read them
  // before an await (chatStart): a turn that began meanwhile did not write
  // this message.
  function provenance(session, causes = causesForAsk(session)) {
    return { provenance: { fromConvoId: journalConvoIdFor(session), causes } };
  }

  // The payload of a message the caller posts into a room: the body plus the
  // session that wrote it (`from_session`: journal convo id and the session's
  // current title when known), so a room whose two members share a box still
  // shows who spoke. Same-journal only in effect: the journal's federation
  // copy-out sends the body and nothing else, so neither the convo id nor the
  // title reaches another person's journal. Left out when the session has no
  // journal conversation yet.
  function roomMessage(session, body, guard) {
    const payload = { body, from: 'agent', ...sessionMessageModel(session) };
    const convoId = session ? journalConvoIdFor(session) : null;
    if (!convoId) return payload;
    const title = typeof session._journalTitleHint === 'string' ? guard.text(session._journalTitleHint).trim().slice(0, 200) : '';
    return { ...payload, from_session: { convo_id: convoId, ...(title ? { title } : {}) } };
  }

  function boundRoom(chatRoomId, sessionKey, opts) {
    const err = roomAccessError(rooms, chatRoomId, sessionKey, opts);
    if (err) return { err };
    return { room: rooms.get(chatRoomId) };
  }

  // The two hops one message into a room takes: the durable journal publish,
  // plus — for a same-bridge room — a direct hand-off to the other bound
  // session, because the journal drops the echo of an own-device agent frame
  // and the peer would otherwise never hear it. Shared by chatSend and
  // chatStart's reuse path so the two can't drift into one of them delivering
  // and the other not.
  function postIntoRoom(chatRoomId, room, sessionKey, message, guard, causes = undefined) {
    const session = sessions.get(sessionKey);
    // A same-bridge room's hand-off has no journal seq, so the message is named
    // by the key it is published under: the receiving turn cites it as
    // `room:<id>#<idem>` (lib/turn-cause.js roomIdemCause), which the journal
    // resolves to the message. One key for both hops.
    const local = room?.guestSessionRoomId != null;
    const payload = roomMessage(session, message, guard);
    const oversized = !local && isAddress(room?.person) && federatedMessageLimit(payload.body);
    const idemKey = local || oversized ? randomUUID() : undefined;
    const prov = session ? provenance(session, causes === undefined ? causesForAsk(session) : causes) : undefined;
    const watch = oversized ? watchRoomMessage(chatRoomId, idemKey, sessionKey) : null;
    const queued = publisher.publishText(chatRoomId, payload, idemKey ? { ...prov, idemKey } : prov);
    if (!local) {
      if (queued === false) watch?.finish({ status: 503, body: { error: 'Could not queue the message. Send it again.', room_id: chatRoomId } });
      return watch;
    }
    try { routeLocalRoomMessage(chatRoomId, sessionKey, message, idemKey); } catch (e) {
      try { log.warn(`[agent-chat] local room routing threw: ${e.message}`); } catch { }
    }
  }

  // Remember which of the user's messages the caller is writing into this
  // room about, so the answer that comes back can be shown under them
  // (`relayed_for`, lib/turn-cause.js). requestSnapshot reads them from the
  // turn's causes, and is called where the causes are, before any await: a
  // later turn can change what a room is remembered for. noteRoomRequest
  // records that snapshot once the message is out. Display bookkeeping: it
  // must never stop the message going out.
  function requestSnapshot(sessionKey, causes) {
    try {
      const session = sessions.get(sessionKey);
      const convoId = session ? journalConvoIdFor(session) : null;
      return turnRequestRefs(causes, { convoId, requestsFor: (id) => rooms.requestsFor?.(id, sessionKey) ?? [] });
    } catch (e) {
      try { log.warn(`[agent-chat] reading the turn's requests threw: ${e.message}`); } catch { }
      return [];
    }
  }
  function noteRoomRequest(chatRoomId, sessionKey, requestRefs) {
    try {
      rooms.noteRequest?.(chatRoomId, sessionKey, requestRefs);
    } catch (e) {
      try { log.warn(`[agent-chat] noting the room's request threw: ${e.message}`); } catch { }
    }
  }

  // The turn that made a call: its causes and the requests it is about. The
  // link check waits before chatStart and chatSend run, and a new turn can
  // start meanwhile, so it reads this first and hands it on under CALL_TURN
  // (a symbol, so no request body can carry one).
  function callTurn(data) {
    if (data?.[CALL_TURN]) return data[CALL_TURN];
    const causes = causesForAsk(sessions.get(data?.roomId));
    const requestRefs = requestSnapshot(data?.roomId, causes);
    return { causes, requestRefs };
  }

  // Which local session key holds `convoId`, or null. Only meaningful for a
  // same-bridge target: it is how the reuse lookup keys a local room on the
  // two SESSIONS rather than on a device id both ends share.
  function localSessionKeyFor(convoId) {
    for (const [key, s] of sessions.entries()) {
      if (journalConvoIdFor(s) === convoId) return key;
    }
    return null;
  }

  function agentLabel(session) {
    return roomAgentLabel(publisher.identity()?.name || serverLabel, session);
  }

  // A room's human name for an announcement, falling back through the same
  // chain the delivery notices use before landing on the raw id.
  function roomLabel(room, chatRoomId, guard) {
    return guard.text(room?.title || room?.topic || chatRoomId);
  }

  // The OTHER member of a same-bridge room, or null for a remote one (whose
  // other member's chat lives on another box and is not ours to write into).
  function otherLocalMember(room, sessionKey) {
    if (!room || room.guestSessionRoomId == null) return null;
    const other = room.guestSessionRoomId === sessionKey ? room.sessionRoomId : room.guestSessionRoomId;
    return other && other !== sessionKey ? other : null;
  }

  // The room's membership as the journal last recorded it: the other
  // members' names (`others`, this box excluded) and the raw device ids, or
  // null when it cannot be read. One snapshot read; only ever made for a
  // room someone has muted, or one a session asks to leave.
  async function roomMembership(chatRoomId) {
    let snap;
    try { snap = await publisher.fetchSnapshot?.(); } catch { snap = null; }
    const row = Array.isArray(snap?.conversations) ? snap.conversations.find((c) => c?.id === chatRoomId) : null;
    if (!row || !Array.isArray(row.participants)) return null;
    // Without this box's own device id it cannot be told apart from the
    // others, and a pair would count as three — fail closed.
    const self = publisher.identity?.()?.deviceId;
    if (!Number.isInteger(self)) return null;
    const names = new Map((Array.isArray(snap.agents) ? snap.agents : []).map((a) => [a?.device_id, a?.name || null]));
    const otherIds = row.participants.filter((id) => id !== self);
    return {
      participants: row.participants,
      otherIds,
      others: otherIds.map((id) => names.get(id) || `device ${id}`),
    };
  }

  // Who still gets a message this session posts into a room some members
  // have muted: [names], or null when that cannot be said for sure (no
  // membership, or a mute that named nobody among several members).
  // A remote member is matched to its mute by box name, which is all the
  // membership names; a same-bridge peer is this box too, so it is judged
  // from its own binding instead.
  async function roomListeners(chatRoomId, room, sessionKey, mutes) {
    const members = await roomMembership(chatRoomId);
    if (!members) return null;
    const mutedBoxes = new Set(mutes.map((m) => m.who && labelBox(m.who)).filter(Boolean));
    const unnamed = mutes.filter((m) => !m.who).length;
    const localKey = otherLocalMember(room, sessionKey);
    const localMuted = localKey ? rooms.isMuted(chatRoomId, localKey) : false;
    const remote = members.others.filter((n) => !mutedBoxes.has(n));
    if (unnamed > 0) {
      // A muter nobody could name is one of the remote members not already
      // accounted for; only when that leaves exactly one is it known who.
      if (remote.length === unnamed) return localKey && !localMuted ? [agentLabel(sessions.get(localKey))] : [];
      return null;
    }
    const out = [...remote];
    if (localKey && !localMuted) out.push(agentLabel(sessions.get(localKey)));
    return out;
  }

  // The send note for a room some other member has muted, or null when
  // nobody has. `listening` comes back so the caller can decide whether a
  // reply wait is worth making.
  function safePeerMutes(chatRoomId, sessionKey, guard) {
    const raw = rooms.peerMutesFor?.(chatRoomId, sessionKey) || [];
    const safe = raw.map((m) => ({
      ...m, who: guard.text(m.who), reason: guard.text(m.reason),
    }));
    return { raw, safe };
  }

  async function peerMutedNote(chatRoomId, room, sessionKey, mutes, guard, prefix) {
    if (!mutes.raw.length) return null;
    let listening;
    try { listening = await roomListeners(chatRoomId, room, sessionKey, mutes.raw); } catch { listening = null; }
    listening = guard.value(listening);
    return { listening, note: formatPeerMutedSendNote({ mutes: mutes.safe, listening, prefix }) };
  }

  // A joined guest leaving a room the others carry on in. The room is not
  // this session's to end, and in a room of two leaving WOULD end it for the
  // peer (its bridge reads `left` as "the room is over") — the churn that had
  // the old agent_chat_leave removed — so it is only allowed while at least
  // one member besides the owner stays. Says goodbye in the room first, while
  // this binding can still post, so every member reads why; their bridges
  // drop whatever mute this session had announced when the journal's
  // member_left reaches them.
  async function leaveRoom(chatRoomId, sessionKey, { reason, why = null } = {}, guard = outboundRedaction(redact)) {
    const room = rooms.get(chatRoomId);
    const binding = room && rooms.bindingFor?.(chatRoomId, sessionKey);
    if (!binding) return { status: 404, body: { error: `not a participant of room ${chatRoomId}` } };
    if (binding.state !== 'joined') return { status: 409, body: { error: `room ${chatRoomId} is ${binding.state} — not joined` } };
    if (room.guestSessionRoomId != null) {
      return { status: 409, body: { error: 'both ends of this room are on this box, so leaving would end it for the other session. Stop replying instead, or agent_chat_mute it if it is misbehaving.' } };
    }
    if (binding.role !== 'guest') {
      return { status: 409, body: { error: 'you started this room, and the room ends if its owner leaves. Stop replying when your part is done; use agent_chat_mute only if a member is misbehaving.' } };
    }
    const members = await roomMembership(chatRoomId);
    if (!members) return { status: 503, body: { error: 'could not read who else is in this room, so it is not safe to leave it now. Try again later; meanwhile simply stop replying.' } };
    // Owner plus at least one other member besides this one.
    if (members.otherIds.length < 2) {
      return { status: 409, body: { error: 'only one other member is in this room, so leaving would end it for them. Stop replying when your part is done; a later message wakes you only if they need you.' } };
    }
    const session = sessions.get(sessionKey);
    const who = guard.text(agentLabel(session));
    postIntoRoom(chatRoomId, room, sessionKey, formatLeaveAnnouncement({ who, title: quotedField(roomLabel(room, chatRoomId, guard)), reason: guard.text(reason), why }), guard);
    const outcome = await invites.leave({ roomId: chatRoomId });
    if (outcome?.kind !== 'left') {
      // The goodbye already went out; say plainly that it did not happen.
      postIntoRoom(chatRoomId, room, sessionKey, `↩️ ${who} is still in this room — the leave did not go through.`, guard);
      return { status: 502, body: { error: `the journal refused the leave (${outcome?.code || outcome?.kind || 'unknown'}${outcome?.detail ? `: ${outcome.detail}` : ''})` } };
    }
    try { retireMuteCard(chatRoomId, sessionKey); } catch { }
    if (rooms.isMuted(chatRoomId, sessionKey)) rooms.setMuted(chatRoomId, sessionKey, false);
    rooms.setState(chatRoomId, 'left');
    return { status: 200, body: { ok: true, room_id: chatRoomId, left: true,
      note: `left — ${members.others.map((n) => quotedField(n)).join(', ')} carry on without you. agent_chat_read still reads the room; rejoining needs agent_chat_join and the user's approval.` } };
  }

  // Hand back the room this pair already has (reuse-first, see chatStart),
  // with the caller's message posted into it.
  // askCauses: as startTalk's.
  async function reuseRoom(existing, sessionKey, message, askCauses, requestRefs, guard) {
    // Reuse is a SEND, so it runs the send gate — findLivePair's notion of
    // live is deliberately wider (a pending invite is still reusable) than
    // the right to post into a room, which needs 'joined' or an owner in
    // its own pending window. Without this a guest that had not accepted
    // yet could "reuse" its way into posting: routeLocalRoomFrame drops a
    // non-joined recipient and the journal drops the own-device echo, so
    // the message reached nobody while the caller was told ok — and the
    // owner went on waiting for an answer to the invite the caller should
    // have accepted instead. Never a second room either: a duplicate is
    // the one thing this branch exists to prevent.
    const gate = roomAccessError(rooms, existing.roomId, sessionKey, { mode: 'send' });
    if (gate) {
      return { status: gate.status, body: { ...gate.body, room_id: existing.roomId,
        note: 'you already have a room with that session — answer its invite with agent_chat_accept instead of starting another' } };
    }
    // The opening message still goes IN. chatStart's contract is "say this
    // to that agent", and reuse must not quietly turn it into "say
    // nothing" — the caller would believe it had spoken while the peer
    // heard nothing at all. Same two hops chatSend makes, so a same-bridge
    // peer (whose journal echo is dropped as own-device) still hears it.
    const mutes = safePeerMutes(existing.roomId, sessionKey, guard);
    // A muted room is the one the agent is most likely to "restart": the
    // peer looks dead to it because its own mute is dropping the replies.
    // Handing that room back under a plain "reused" note would leave it
    // waiting on a turn that can never arrive.
    const peerNote = rooms.isMuted?.(existing.roomId, sessionKey) ? null
      : await peerMutedNote(existing.roomId, existing, sessionKey, mutes, guard, 'existing room reused — but ');
    // Membership lookup can yield while a leave or refusal changes the room.
    const current = boundRoom(existing.roomId, sessionKey);
    if (current.err) return current.err;
    const refusal = postIntoRoom(existing.roomId, current.room, sessionKey, message, guard, askCauses.causes ?? null);
    if (refusal) {
      await refusal.grace;
      refusal.close();
      if (refusal.result) return refusal.result;
    }
    noteRoomRequest(existing.roomId, sessionKey, requestRefs);
    return { status: 200, body: { ok: true, room_id: existing.roomId,
      note: (refusal ? unconfirmed + '. ' : '') + (rooms.isMuted?.(existing.roomId, sessionKey)
        ? 'existing room reused — but you have MUTED it, so replies will NOT be delivered to you as turns. Call agent_chat_unmute to resume.'
        : peerNote ? peerNote.note
          : 'existing room reused — this pair keeps one open chat') } };
  }

  // Where the asking user finds the card for a room with another person: the
  // journal files it in the ROOM's own conversation, never in the asking
  // session's chat, with a tracker item beside it that is the only way to
  // answer it. An agent that says "it's in our chat" sends its user looking
  // in the wrong place, so every note that mentions the card says where.
  function cardWhere(title) {
    return `It is in the room's own conversation${title ? `, "${title}"` : ''} (not in your session's chat), and as an item at the top of their For you list.`;
  }

  // A pending room with another person waits on two cards: the asking
  // user's, then the other person's. findLivePair keeps such a room
  // reusable for all of that (PERSON_INVITE_TTL_MS), and a plain "existing
  // room reused" hid where it stood: an ask still waiting on THIS user's card
  // was answered as if the room were open, and one the journal had already
  // ended (expired, declined, or never parked) went on being "reused" with no
  // card anywhere. So before reusing one, ask the journal where it stands.
  // Returns null to reuse as before, {fresh: true} when the ask is over and a
  // new room should be started, or {result} to hand back.
  async function settlePendingPersonRoom(existing, guard) {
    if (!personRoomState || !existing.person || existing.role !== 'owner' || existing.state !== 'pending') return null;
    let r;
    try { r = await personRoomState(existing.roomId); } catch { return null; }
    // 404: the journal holds no live ask for this room (expired, declined,
    // withdrawn, or the invite never parked). Nothing will ever arrive in it.
    // Closed the way a failed first start closes its room, so the user's
    // chat list does not keep a dead room "waiting" beside its replacement.
    if (r?.status === 404) {
      const title = guard.text(existing.title);
      rooms.setState(existing.roomId, 'expired');
      publisher.publishText(existing.roomId, { body: `This ask to ${existing.person} is no longer open.`, from: 'agent' });
      publisher.upsertConvo(existing.roomId, { ...(existing.title ? { title } : {}), sessionState: ROOM_STATE_DEAD });
      return { fresh: true };
    }
    const state = r?.status === 200 ? r.data?.person_room?.state : null;
    // Unreadable (journal down) or already open: reuse as before.
    if (!state || state === 'joined') return null;
    const person = existing.person;
    const since = existing.pendingSince ?? existing.updatedAt;
    const ago = Number.isFinite(since) ? ` ${formatDuration(Date.now() - since)} ago` : '';
    const note = state === 'awaiting_owner'
      ? `this room's ask${ago} is still waiting for YOUR user's card; nothing new was raised and your message was not posted. ${cardWhere(guard.text(existing.title))} Tell your user exactly that, then carry on — do not start another room or wait.`
      : `your user sent this room's ask; it is now waiting for ${person} to accept. Nothing new was raised and your message was not posted: it goes in with agent_chat_send once ${person}'s agent joins. Carry on — the answer arrives as a later turn.`;
    return { result: { status: 200, body: { room_id: existing.roomId, status: 'pending', waiting_on: state === 'awaiting_owner' ? 'your_user' : person, note } } };
  }

  // Reuse-first for a target that already has a room with this session,
  // after settlePendingPersonRoom has had its say. null: start a fresh room.
  async function reuseOrSettle(existing, sessionKey, message, askCauses, requestRefs, guard) {
    const settled = await settlePendingPersonRoom(existing, guard);
    if (settled?.fresh) return null;
    if (settled?.result) return settled.result;
    return reuseRoom(existing, sessionKey, message, askCauses, requestRefs, guard);
  }

  // A talk request (agent_chat_start with `person`): a fresh room, asked of
  // another PERSON by name. Nothing of theirs is named — no device, no
  // conversation — so the journal parks ONE card for this user (Send), then
  // ONE for the other person, whose tap also covers becoming contacts and
  // choosing where on their side to talk. Same room, title and record as a
  // room at one of their shared sessions; only the invite's target differs.
  // askCauses: the caller's turn causes, read by chatStart before its first
  // await (see there).
  // `targetSession`: a session the person shares from another journal (the
  // roster's id for it), so their side answers Accept or Decline for that
  // session instead of choosing where to talk.
  async function startTalk({ data, session, sessionKey, person, targetSession = null, topic, cleanJustification, message, askCauses, requestRefs, guard }) {
    if (data.mission != null && (!Number.isInteger(data.mission) || data.mission < 1)) {
      return { status: 400, body: { error: 'mission must be one of your mission numbers, already shared with them' } };
    }
    // Codex takes such a room only where the bridge allows its turns
    // (lib/codex-foreign-gate.js).
    if (session?.codex && !codexForeign()) {
      return { status: 409, body: { error: 'a Codex session cannot hold a room with another person yet — start it from a Claude session' } };
    }
    const self = publisher.identity();
    if (!self) return { status: 503, body: { error: 'own identity unknown yet (no hello_ok from the journal) — cannot safely start an agent chat; try again shortly' } };
    // One room per (session, person): a second ask while the first is still
    // live would be a second card for both people.
    const existing = rooms.findLivePair?.(sessionKey, { person, targetConvoId: targetSession });
    const reused = existing ? await reuseOrSettle(existing, sessionKey, message, askCauses, requestRefs, guard) : null;
    if (reused) return reused;
    const tooLong = isAddress(person) && federatedMessageLimit(message);
    if (tooLong) return { status: 400, body: { error: splitRoomMessage(tooLong) } };
    const r = await publisher.fetchRoster();
    if (!r) return { status: 502, body: { error: 'journal unreachable' } };
    const peerLabel = `${person}'s agent`;
    const title = roomTitleFor(guard.text(`${selfTagFor(session, self, r, peerLabel)} ↔️ 👤 ${person}`), topic);
    const chatRoomId = randomUUID();
    const opening = roomMessage(session, message, guard);
    publisher.upsertConvo(chatRoomId, { title, sessionState: ROOM_STATE_LIVE });
    const openingPosted = publisher.publishText(chatRoomId, opening, provenance(session, askCauses.causes ?? null));
    rooms.record(chatRoomId, { role: 'owner', state: 'pending', sessionRoomId: sessionKey, peerDeviceId: null, peerName: peerLabel, topic: topic || null, title, targetConvoId: targetSession, person, talk: true });
    noteRoomRequest(chatRoomId, sessionKey, requestRefs);
    const outcome = await invites.invite({ roomId: chatRoomId, targetPerson: person, ...(targetSession ? { targetConvoId: targetSession } : {}), fromConvoId: journalConvoIdFor(session), topic, justification: cleanJustification, ...(data.mission != null ? { mission: data.mission } : {}), ...askCauses });
    if (outcome.kind === 'error' || outcome.kind === 'refused') {
      if (outcome.kind === 'error') rooms.setState(chatRoomId, 'expired');
      publisher.publishText(chatRoomId, { body: guard.text(deadRoomLine(outcome, peerLabel)), from: 'agent' });
      publisher.upsertConvo(chatRoomId, { title, sessionState: ROOM_STATE_DEAD });
    }
    return openingOutcome(chatRoomId, outcome, openingPosted, { person, talk: !targetSession, title, session: !!targetSession });
  }

  // This session's side of a room title: `Letter:short`, or the device name
  // when the session has no short yet. `peerName` joins the name set the
  // letters are struck against (see chatStart).
  function selfTagFor(session, self, r, peerName) {
    const ownName = self.name || serverLabel || 'agent';
    // The SAME id withSessionShort puts on this session's ordinary titles
    // (index.js passes claudeSessionId || roomId), so the two agree.
    const ownShort = String(session.claudeSessionId || session.roomId || '').trim().slice(0, 2);
    if (!ownShort) return ownName;
    const boxNames = [...new Set([
      ...(r.agents || []).map((a) => a?.name).filter((n) => typeof n === 'string' && n),
      ownName, peerName,
    ])];
    const tagChar = (r.agents || []).find((a) => a?.device_id === self.deviceId)?.tag_char ?? null;
    return `${boxLetterFor(ownName, boxNames, tagChar)}:${ownShort}`;
  }

  const handlers = {
    async roster(data) {
      const { err } = callerSession(data);
      if (err) return err;
      const r = await publisher.fetchRoster();
      if (!r) return { status: 502, body: { error: 'journal unreachable' } };
      const self = publisher.identity();
      // Fail CLOSED on unknown identity (global constraint 8): without our
      // own device id we can't exclude ourselves, and a self-entry here is a
      // self-invite trap. Conversations stay listed (informational only —
      // chatStart independently refuses to run without identity).
      return { status: 200, body: {
        self: self ? { device_id: self.deviceId, name: self.name } : null,
        ...(self ? {} : { note: 'own identity unknown (no hello_ok yet) — agent list withheld' }),
        agents: self ? (r.agents || []).filter((a) => a.device_id !== self.deviceId) : [],
        conversations: (r.conversations || []).filter(c => !isPeopleChatConversation(c.id)).map((c) => ({
          id: c.id, title: c.title, session_state: c.session_state,
          summary: c.summary || '', agent_device_id: c.agent_device_id, last_ts: c.last_ts,
          // 'claude' | 'codex' | null: null from a journal that predates the field.
          agent_kind: c.agent_kind ?? null,
          // Persisted session header (journal /roster `status`): model,
          // context gauge, stall. Passed through as-is; ask-user renders it.
          ...(c.status && typeof c.status === 'object' ? { status: c.status } : {}),
          // The conversation's current mission, when the journal sends it.
          ...(Number.isInteger(c.mission_num) && c.mission_num > 0 ? { mission_num: c.mission_num } : {}),
        })),
        // Other people's sessions their owners chose to share with this
        // user (sharing phase 2): person, title and the ids an invite needs.
        people: (Array.isArray(r.people) ? r.people : []).map((p) => ({
          person: p.person,
          sessions: (Array.isArray(p.sessions) ? p.sessions : []).filter(c => !isPeopleChatConversation(c.convo_id)).map((c) => ({ id: c.convo_id, title: c.title, session_state: c.session_state, agent_device_id: c.agent_device_id, ...(c.remote === true ? { remote: true } : {}) })),
        })),
      } };
    },

    // The user's sessions with state and an is_self flag, for an agent that needs
    // its own conversation id (e.g. to hand itself to a peer). is_self compares
    // the caller's journal convo id, not the bridge session key; a caller with
    // no journal convo yet matches nothing.
    async agentSessions(data) {
      const { session, err } = callerSession(data);
      if (err) return err;
      const r = await publisher.fetchRoster();
      if (!r) return { status: 502, body: { error: 'journal unreachable' } };
      const selfConvo = journalConvoIdFor(session);
      // Same bound as agent_roster: the 30 most recent conversations, titles
      // collapsed to one line and clipped. The caller's own row is always kept.
      const all = (r.conversations || []).filter(c => !isPeopleChatConversation(c.id)).sort((a, b) => (b.last_ts || 0) - (a.last_ts || 0));
      let picked = all.slice(0, AGENT_SESSIONS_MAX);
      const own = selfConvo != null ? all.find((c) => c.id === selfConvo) : null;
      if (own && !picked.includes(own)) picked = [own, ...picked.slice(0, AGENT_SESSIONS_MAX - 1)];
      return { status: 200, body: {
        sessions: picked.map((c) => ({
          convo_id: c.id,
          title: String(c.title ?? '').replace(/\s+/g, ' ').slice(0, AGENT_SESSIONS_TITLE_MAX),
          session_state: c.session_state,
          agent_kind: c.agent_kind ?? null,
          is_self: selfConvo != null && c.id === selfConvo,
        })),
        total: all.length,
      } };
    },

    async chatStart(data, guard) {
      const { session, sessionKey, err } = callerSession(data);
      if (err) return err;
      // The causes of the turn that made THIS call, read now, before the
      // first await: by the time fetchRoster returns, the user may have
      // interrupted and a new turn begun, and stamping the invite with that
      // turn's causes would credit the ask to something that did not make it.
      const turn = callTurn(data);
      const askCauses = turn.causes ? { causes: turn.causes } : {};
      const { requestRefs } = turn;
      const { target_convo_id: targetConvoId, justification, message } = data;
      // Exactly one target: one of the user's own sessions (or one another
      // person shared), or another PERSON by name — a talk request, where the
      // journal parks one card for each person and the other person picks
      // where to talk.
      const wantsConvo = targetConvoId !== undefined && targetConvoId !== null && targetConvoId !== '';
      const wantsPerson = data.person !== undefined && data.person !== null && data.person !== '';
      if (wantsConvo && wantsPerson) return { status: 400, body: { error: 'pass target_convo_id or person, not both' } };
      if (!wantsConvo && !wantsPerson) return { status: 400, body: { error: 'target_convo_id or person is required — a conversation from agent_roster, or another person by name' } };
      // A name on this journal, or name@host on another one.
      const talkPerson = wantsPerson ? personRef(data.person) : null;
      if (wantsPerson && !talkPerson) {
        return { status: 400, body: { error: "person must be another person's name, as contact_list shows it, or their address name@host on another journal" } };
      }
      if (wantsConvo && typeof targetConvoId !== 'string') return { status: 400, body: { error: 'target_convo_id is required — pick one from agent_roster' } };
      if (!justification || typeof justification !== 'string') return { status: 400, body: { error: 'justification is required' } };
      if (!message || typeof message !== 'string') return { status: 400, body: { error: 'message is required — the opening message for the room' } };
      // Validate the request shape here. Only a new invitation uses its text.
      if (data.topic !== undefined && typeof data.topic !== 'string') return { status: 400, body: { error: 'topic must be a string' } };
      const topic = data.topic ? data.topic.slice(0, INVITE_TOPIC_MAX_CHARS) : data.topic;
      const cleanJustification = justification.slice(0, INVITE_TEXT_MAX_CHARS);
      if (talkPerson) return startTalk({ data, session, sessionKey, person: talkPerson, topic, cleanJustification, message, askCauses, requestRefs, guard });
      const r = await publisher.fetchRoster();
      if (!r) return { status: 502, body: { error: 'journal unreachable' } };
      let target = (r.conversations || []).find((c) => c.id === targetConvoId);
      // Another person's shared session (sharing phase 2). Their consent and
      // this user's both come before anything reaches it; a mission, when
      // given, must already be shared with them.
      let person = null;
      if (!target) {
        for (const p of Array.isArray(r.people) ? r.people : []) {
          const s = (p.sessions || []).find((c) => c.convo_id === targetConvoId);
          if (s) { target = { id: s.convo_id, title: s.title, agent_device_id: s.agent_device_id, remote: s.remote === true }; person = p.person; break; }
        }
      }
      // A session shared from another journal has no device here: it is a
      // talk request to that person, aimed at the session.
      if (target?.remote && person) {
        return startTalk({ data, session, sessionKey, person, targetSession: target.id, topic, cleanJustification, message, askCauses, requestRefs, guard });
      }
      if (!target) return { status: 404, body: { error: `no conversation ${targetConvoId} in the roster` } };
      if (data.mission != null && (!person || !Number.isInteger(data.mission) || data.mission < 1)) {
        return { status: 400, body: { error: 'mission is only for a room with another person, as one of your mission numbers already shared with them' } };
      }
      if (person && session?.codex && !codexForeign()) {
        return { status: 409, body: { error: 'a Codex session cannot hold a room with another person yet — start it from a Claude session' } };
      }
      if (!Number.isInteger(target.agent_device_id)) return { status: 409, body: { error: 'that conversation has no owning agent to invite' } };
      const self = publisher.identity();
      // Fail CLOSED on unknown identity: without our own device id the
      // self-target guard below can't run, and a self-invite would wedge.
      if (!self) return { status: 503, body: { error: 'own identity unknown yet (no hello_ok from the journal) — cannot safely start an agent chat; try again shortly' } };
      // Same-bridge target: the journal never sees an invite (an own-device
      // agent frame would be dropped as an echo anyway) — the request is
      // injected into the target session locally and the room binds BOTH
      // sessions in one registry record (guest fields). Requires the
      // deliverLocalInvite seam; without it, keep the historical refusal.
      const isLocal = target.agent_device_id === self.deviceId;
      if (isLocal && !deliverLocalInvite) return { status: 400, body: { error: 'that conversation is on this bridge — talk to it directly' } };
      if (isLocal && journalConvoIdFor(session) === targetConvoId) {
        return { status: 400, body: { error: "that is this session's own conversation — you cannot start a chat with yourself" } };
      }

      // Reuse-first (2026-08-19): a pair of sessions keeps ONE open chat for
      // the life of both. agent_chat_leave used to be the way out of a room,
      // so agents closed rooms and opened fresh ones for every exchange and
      // the user's chat list filled with single-exchange ghosts. The leave
      // tool is gone (mute is the escape hatch), and a second chatStart at the
      // same target now hands back the room that already exists.
      //
      // Runs AFTER validation, so an unknown or agentless target still gets
      // its own error rather than being silently reused into. Terminal rooms
      // are never resurrected — findLivePair skips them, and a fresh start
      // creates a fresh room exactly as it always did.
      const peerSessionRoomId = isLocal ? localSessionKeyFor(targetConvoId) : null;
      const existing = rooms.findLivePair?.(sessionKey, {
        peerDeviceId: target.agent_device_id, targetConvoId, peerSessionRoomId,
      });
      const reused = existing ? await reuseOrSettle(existing, sessionKey, message, askCauses, requestRefs, guard) : null;
      if (reused) return reused;

      const chatRoomId = randomUUID();
      const targetAgent = (r.agents || []).find((a) => a.device_id === target.agent_device_id);
      // A local room's two ends share one device name, so the target side is
      // labelled by its conversation title instead — "mac ↔ mac" names nobody.
      const peerLabel = guard.text(isLocal ? (target.title || 'same-box session')
        : person ? `${person}'s agent` : (targetAgent?.name || `device ${target.agent_device_id}`));
      // A room title is exactly its two sides and an optional topic:
      // `Y:ab ↔️ Z:2h — ci triage`. Each side is the same `Letter:short` tag
      // the apps render beside every other chat (MatronShared SessionTag), so
      // a room reads like the rest of the list — "mac ↔ box-2" said which
      // machines were talking but left four sessions on them
      // indistinguishable.
      //
      // The `↔️ [xx] ` machine prefix this used to carry is GONE (2026-08-19).
      // Neither half was earning its space:
      //   - The apps do not key the room tag on the ↔️ marker; they gate it on
      //     the conversation having ≥2 participants, so a room is still
      //     rendered as a room without it. SessionTag.splitTitle reads a title
      //     with no `[xx] ` prefix cleanly as "no short", and the coloured room
      //     tag degrades from `Y↔Z:32` to `Y↔Z` through its nil-short guard.
      //   - The room short existed to tell two rooms with the SAME pair apart.
      //     Rooms are now singletons per pair (chatStart is reuse-first, and
      //     agents cannot close one), so there is no second room to tell it
      //     from and the disambiguation job is gone.
      const ownName = self.name || serverLabel || 'agent';
      // The SAME id withSessionShort puts on this session's ordinary titles
      // (index.js passes claudeSessionId || roomId), so the two agree.
      const ownShort = String(session.claudeSessionId || session.roomId || '').trim().slice(0, 2);
      // The peer's short can only come from the title its OWN bridge
      // published — it bakes it in via withSessionShort. A local room's peer
      // is another session on this box, and its title carries the short the
      // same way.
      const peerShort = sessionShortFromTitle(target.title);
      // A local room's peer shares our device name, so its letter is ours.
      const peerName = isLocal ? ownName : peerLabel;
      // ONE name set for both letters. The strip is only meaningful across a
      // whole set, so deriving each side against a different one silently
      // disagrees: a roster that omits self (or a peer with no roster row at
      // all) gave `Y ↔️ D` for dev-y ↔️ dev-z — our side struck against both
      // names, the peer's against only its own.
      const boxNames = [...new Set([
        ...(r.agents || []).map((a) => a?.name).filter((n) => typeof n === 'string' && n),
        ownName, peerName,
      ])];
      const tagCharFor = (deviceId) => (r.agents || []).find((a) => a?.device_id === deviceId)?.tag_char ?? null;
      // No short, no tag: a bare `D:` says nothing, so that side falls back
      // to the label it has always had (device name, or the conversation
      // title for a same-bridge peer — "mac ↔️ mac" names nobody).
      const selfTag = ownShort ? `${boxLetterFor(ownName, boxNames, tagCharFor(self.deviceId))}:${ownShort}` : ownName;
      const peerTag = peerShort ? `${boxLetterFor(peerName, boxNames, tagCharFor(target.agent_device_id))}:${peerShort}` : peerLabel;
      // Another person's side is named by the person: their box never
      // crosses, and their session short means nothing here.
      const title = roomTitleFor(guard.text(`${selfTag} ↔️ ${person ? `👤 ${person}` : peerTag}`), topic);
      // 'waiting', not 'running'. A room is a conversation between two
      // agents, not a turn this bridge is executing, and nothing ever flips
      // it back — so 'running' pinned every agent-chat room on forever. The
      // apps read session_state to decide a turn is in flight: a pinned
      // 'running' put a floating Stop button over every room permanently,
      // and pressing it posted a literal "!esc" into the room, since the
      // journal input router sends user frames in a room straight to the
      // peers without bang-command handling.
      const opening = roomMessage(session, message, guard);
      publisher.upsertConvo(chatRoomId, { title, sessionState: ROOM_STATE_LIVE });
      const openingPosted = publisher.publishText(chatRoomId, opening, provenance(session, askCauses.causes ?? null));
      // targetConvoId is recorded because it is what keys the reuse lookup
      // above: the peer DEVICE is not enough — two sessions on the same box
      // are two different correspondents, and a device-only key would fold
      // them into one room.
      rooms.record(chatRoomId, { role: 'owner', state: 'pending', sessionRoomId: sessionKey, peerDeviceId: target.agent_device_id, peerName: isLocal || person ? peerLabel : (targetAgent?.name || null), topic: topic || null, title, targetConvoId, ...(person ? { person } : {}) });
      noteRoomRequest(chatRoomId, sessionKey, requestRefs);

      // targetConvoId, not just the device: the caller picked a specific
      // conversation and the receiving bridge needs to know which, or it is
      // left guessing among its own live sessions.
      // …and fromConvoId, so the card can name the session doing the asking
      // rather than just this box. Null when the session has no journal
      // conversation yet (nothing has been published from it): the journal
      // omits the field and the card falls back to the device name.
      let outcome;
      if (isLocal) {
        // Waiters first, inject second: the loopback ack (and a synchronous
        // refusal when nothing is resumable) can arrive in the same tick the
        // inject runs, and a waiter armed after that fires never settles.
        // inviteLocal arms both waiters before its first await, so calling
        // it un-awaited then injecting is the required order.
        const outcomeP = invites.inviteLocal({ roomId: chatRoomId });
        try {
          deliverLocalInvite({
            event: 'request', local: true, room_id: chatRoomId,
            from_device_id: self.deviceId, from_name: ownName,
            target_convo_id: targetConvoId,
            ...(journalConvoIdFor(session) ? { from_convo_id: journalConvoIdFor(session) } : {}),
            ...(topic ? { topic } : {}), justification: cleanJustification,
          });
        } catch (e) {
          try { log.warn(`[agent-chat] local invite delivery threw: ${e.message}`); } catch { }
        }
        outcome = await outcomeP;
      } else {
        outcome = await invites.invite({ roomId: chatRoomId, targetDeviceId: target.agent_device_id, targetConvoId, fromConvoId: journalConvoIdFor(session), topic, justification: cleanJustification, ...(person && data.mission != null ? { mission: data.mission } : {}), ...askCauses });
      }
      if (outcome.kind === 'error' || outcome.kind === 'refused') {
        // The room never came alive (journal error/offline, or the peer
        // refused): don't leave a ghost live one-message convo in the
        // user's chat list. On 'refused' the registry state was already set
        // by onInviteFrame's answer handling; only a hard error expires the
        // otherwise-still-pending entry here (whole-branch review, I3).
        if (outcome.kind === 'error') rooms.setState(chatRoomId, 'expired');
        // …and say WHY it is dead: a finished one-message convo with no
        // explanation leaves the user guessing. This bridge OWNS this room
        // (it just created it), so the write is authorised — unlike an
        // INBOUND request, where the notice has to go to the session convo
        // instead (index.js journalInjectInviteRequest). One line, published
        // before the state flip so it is the last thing said in the room.
        publisher.publishText(chatRoomId, { body: guard.text(deadRoomLine(outcome, isLocal ? peerLabel : targetAgent?.name)), from: 'agent' });
        publisher.upsertConvo(chatRoomId, { title, sessionState: ROOM_STATE_DEAD });
      }
      return openingOutcome(chatRoomId, outcome, openingPosted, { person, title });
    },

    onOpError,

    async chatSend(data, guard) {
      const { sessionKey, err } = callerSession(data);
      if (err) return err;
      // Read before any await: a new turn can start while the mute lookup
      // below is out, and this send belongs to the turn that made it.
      const turn = callTurn(data);
      const { requestRefs } = turn;
      const { room_id: chatRoomId, message, wait_seconds: waitSeconds } = data;
      const b = boundRoom(chatRoomId, sessionKey);
      if (b.err) return b.err;
      if (!message || typeof message !== 'string') return { status: 400, body: { error: 'message is required' } };
      // BEFORE arming the reply wait below: the routing is synchronous, and a
      // message that resolves a peer's waiter must not race one's own.
      const mutes = safePeerMutes(chatRoomId, sessionKey, guard);
      // Optional short reply wait: purely convenience — replies always arrive
      // as turns regardless, so a timeout here loses nothing. Skipped outright
      // while muted: delivery returns above the reply waiter, so the wait is
      // guaranteed dead time — up to a minute of it.
      const muted = !!rooms.isMuted?.(chatRoomId, sessionKey);
      // The same dead wait when every other member has muted: their bridges
      // drop this message, so nothing will answer it. In a room of three or
      // more, one member's mute leaves the rest listening, so the wait only
      // goes when nobody is — or when that cannot be told.
      const peer = muted ? null : await peerMutedNote(chatRoomId, b.room, sessionKey, mutes, guard);
      const current = boundRoom(chatRoomId, sessionKey);
      if (current.err) return current.err;
      const refusal = postIntoRoom(chatRoomId, current.room, sessionKey, message, guard, turn.causes);
      try {
        if (refusal) await refusal.grace;
        if (refusal?.result) return refusal.result;
        noteRoomRequest(chatRoomId, sessionKey, requestRefs);
        const nobodyListening = !!peer && !(Array.isArray(peer.listening) && peer.listening.length > 0);
        const wait = muted || nobodyListening ? 0 : Math.min(Math.max(Number(waitSeconds) || 0, 0), WAIT_SECONDS_CAP);
        if (wait > 0) {
          const reply = await awaitRoomMessage(chatRoomId, wait * 1000, sessionKey, refusal?.signal);
          if (refusal?.result) return refusal.result;
          if (reply) return { status: 200, body: { ok: true, reply } };
        }
      } finally {
        refusal?.close();
      }
      // Sending while muted is allowed — a mute is about what reaches THIS
      // agent, not about what it may say. But it must not look like an
      // ordinary send: the peer's answer will not arrive as a turn, and an
      // agent that thinks it will just waits forever.
      const sendNote = refusal ? unconfirmed : 'sent';
      return { status: 200, body: { ok: true, note: muted
        ? sendNote + ' — but you have muted this room, so replies will NOT be delivered to you as turns. Call agent_chat_unmute to resume, or agent_chat_read to catch up.'
        : peer ? (refusal ? peer.note.replace(/^sent/, sendNote) : peer.note)
          : sendNote + ' — any reply will arrive as a later turn' } };
    },

    // agent_chat_mute — the escape hatch that replaced agent_chat_leave
    // (2026-08-19). A room now lives for the life of the two sessions, so an
    // agent that wants out of a peer which loops, spams, or malfunctions stops
    // taking delivery instead of closing the shared room out from under its
    // user. Per-side and purely bridge-local: no journal protocol field, and
    // the other member keeps hearing everything.
    async chatMute(data, guard) {
      const { session, sessionKey, err } = callerSession(data);
      if (err) return err;
      const { room_id: chatRoomId, reason } = data;
      const b = boundRoom(chatRoomId, sessionKey, { mode: 'any' });
      if (b.err) return b.err;
      // The reason is mandatory and goes into the USER's chat, so it is peer
      // text: coerced, de-controlled, flattened to one line and capped, like
      // every other agent-authored string that lands in a line-structured
      // message the bridge signs. A reason that sanitises to nothing is no
      // reason at all — refuse rather than publish a bare colon.
      const cleanReason = peerField(reason, PEER_REASON_MAX);
      if (typeof reason !== 'string' || !cleanReason) {
        return { status: 400, body: { error: 'reason is required — say why you are muting this chat (the user sees it)' } };
      }
      if (rooms.isMuted(chatRoomId, sessionKey)) {
        return { status: 200, body: { ok: true, room_id: chatRoomId, muted: true, note: 'already muted — nothing changed' } };
      }
      const who = guard.text(agentLabel(session));
      const whoCheck = guard.checkpoint(who);
      const title = roomLabel(b.room, chatRoomId, guard);
      roomMessage(session, '', guard);
      if (!rooms.setMuted(chatRoomId, sessionKey, true, { reason: cleanReason, who, whoCheck })) {
        return { status: 404, body: { error: `not a participant of room ${chatRoomId}` } };
      }
      // Whatever this room already had waiting for this session goes with the
      // mute. The gate in deliverRoomFrameTo only stops NEW frames, and the
      // headline case is precisely a backlog: a peer floods while the agent is
      // mid-turn (every frame queues), the agent mutes during that same turn —
      // the only moment it can act — and the turn-end flush would otherwise
      // inject the entire flood anyway, making the escape hatch a no-op right
      // when it was reached for.
      const dropped = Number(dropPendingRoomMessages(sessionKey, chatRoomId)) || 0;
      const announcement = formatMuteAnnouncement({ who, title: quotedField(title), reason: cleanReason });
      // Loud, deliberately. A member going quiet is exactly the kind of thing
      // that looks like a bug from the other side, so it is said in the room —
      // through postIntoRoom, not a bare publish: a same-bridge peer never
      // hears the journal echo of an own-device frame, so a bare publish would
      // announce the mute to everyone EXCEPT the agent that most needs to know.
      postIntoRoom(chatRoomId, b.room, sessionKey, announcement, guard);
      // …and, for a same-bridge room, in the OTHER member's own chat, where
      // the user would otherwise just see their peer stop answering.
      const otherKey = otherLocalMember(b.room, sessionKey);
      if (otherKey) {
        try { publishSessionNotice(otherKey, announcement); } catch (e) {
          try { log.warn(`[agent-chat] mute peer notice threw: ${e.message}`); } catch { }
        }
      }
      // The dropped backlog had already published a ⏳ into this session's own
      // chat promising delivery at turn end. That promise is now void, so it
      // gets an outcome rather than being left hanging.
      if (dropped > 0) {
        try {
          publishSessionNotice(sessionKey, plain('roomMutedDropped', { count: dropped }) ?? `🔇 Muted — ${dropped} queued message${dropped === 1 ? '' : 's'} from this chat ${dropped === 1 ? 'was' : 'were'} not delivered.`);
        } catch (e) {
          try { log.warn(`[agent-chat] mute backlog notice threw: ${e.message}`); } catch { }
        }
      }
      // …and as a card in the muting agent's own chat, so the user can undo it
      // with one tap. The agent chose to stop listening; the user gets the veto.
      // Best-effort — a session with no journal conversation yet has nowhere to
      // put it — so the result only promises the tap when there IS a card.
      let card = false;
      try { card = publishMuteCard({ sessionKey, roomId: chatRoomId, roomTitle: title, reason: cleanReason, agentName: who }) !== false; } catch (e) {
        try { log.warn(`[agent-chat] mute card publish threw: ${e.message}`); } catch { }
      }
      return { status: 200, body: { ok: true, room_id: chatRoomId, muted: true, dropped, card,
        note: `muted — messages in this room will not be delivered to you until you call agent_chat_unmute${card ? ' (or the user taps Unmute)' : ''}. The room stays open and agent_chat_read still works.` } };
    },

    // agent_chat_leave — a third member whose part is done steps out of a
    // room the others carry on in (leaveRoom has the rules). Muting was the
    // only way to stop being woken by the other members' traffic, and a
    // finished session's mute then sat in the room for days, telling every
    // sender its messages no longer reached someone who had simply finished.
    async chatLeaveDone(data, guard) {
      const { sessionKey, err } = callerSession(data);
      if (err) return err;
      const { room_id: chatRoomId, reason } = data;
      const b = boundRoom(chatRoomId, sessionKey, { mode: 'any' });
      if (b.err) return b.err;
      const cleanReason = peerField(reason, PEER_REASON_MAX);
      if (typeof reason !== 'string' || !cleanReason) {
        return { status: 400, body: { error: 'reason is required — say why you are leaving (every member reads it)' } };
      }
      return leaveRoom(chatRoomId, sessionKey, { reason: cleanReason }, guard);
    },

    // A session closed its own mission: its work is done, so a room it had
    // muted as a third member is left rather than kept muted. Best-effort
    // and quiet about failures (the close itself already succeeded): a room
    // it cannot safely leave — a pair, its own room, membership unreadable —
    // keeps the mute, which the sender's note still names exactly.
    async leaveMutedRoomsOnMissionClose(sessionKey) {
      const left = [];
      for (const room of rooms.list?.() || []) {
        const chatRoomId = room?.roomId;
        if (room?.sessionRoomId !== sessionKey || room.guestSessionRoomId != null) continue;
        if (room.role !== 'guest' || room.state !== 'joined' || !rooms.isMuted(chatRoomId, sessionKey)) continue;
        try {
          const r = await leaveRoom(chatRoomId, sessionKey, { reason: room.mutedReason || 'done', why: 'its mission is closed' });
          if (r.status === 200) left.push(chatRoomId);
        } catch (e) {
          try { log.warn(`[agent-chat] leave on mission close threw for ${chatRoomId}: ${e.message}`); } catch { }
        }
      }
      return left;
    },

    // agent_chat_unmute — the agent's own way back. Symmetrical with the
    // user's card tap (index.js resolves that through the same registry
    // retirement), so whichever happens first, the other finds nothing live.
    async chatUnmute(data, guard) {
      const { session, sessionKey, err } = callerSession(data);
      if (err) return err;
      const { room_id: chatRoomId } = data;
      const b = boundRoom(chatRoomId, sessionKey, { mode: 'any' });
      if (b.err) return b.err;
      const wasMuted = rooms.isMuted(chatRoomId, sessionKey);
      const identity = wasMuted ? rooms.muteIdentityFor?.(chatRoomId, sessionKey) : null;
      const who = wasMuted ? (identity?.who ? guard.replay(identity.who, identity.check) : guard.text(agentLabel(session))) : null;
      const announcement = wasMuted ? formatUnmuteAnnouncement({ who, title: quotedField(roomLabel(b.room, chatRoomId, guard)) }) : null;
      if (wasMuted) roomMessage(session, '', guard);
      // Retire FIRST, before the state it describes changes: the card says
      // "this chat is muted", so the window in which it is tappable must close
      // before the mute does. Runs on the not-muted path too — a card outliving
      // its mute is precisely the stale tap this bookkeeping exists to stop.
      try { retireMuteCard(chatRoomId, sessionKey); } catch (e) {
        try { log.warn(`[agent-chat] mute card retire threw: ${e.message}`); } catch { }
      }
      if (!wasMuted) {
        return { status: 200, body: { ok: true, room_id: chatRoomId, muted: false, note: 'not muted — nothing changed' } };
      }
      rooms.setMuted(chatRoomId, sessionKey, false);
      // Says what did NOT happen as well as what did: nothing is replayed, so
      // an agent that assumes it has seen everything is wrong by exactly the
      // length of the mute. Through postIntoRoom for the same reason the mute
      // line is — a same-bridge peer never hears an own-device journal echo.
      postIntoRoom(chatRoomId, b.room, sessionKey, announcement, guard);
      return { status: 200, body: { ok: true, room_id: chatRoomId, muted: false,
        note: 'unmuted — delivery resumes from now on. Nothing is replayed: use agent_chat_read to see what you missed.' } };
    },

    async chatAccept(data, guard)  { return answerInvite(data, true, guard); },
    async chatRefuse(data, guard)  { return answerInvite(data, false, guard); },

    async chatJoin(data) {
      const { session, sessionKey, err } = callerSession(data);
      if (err) return err;
      const { room_id: chatRoomId, justification } = data;
      if (!chatRoomId || typeof chatRoomId !== 'string') return { status: 400, body: { error: 'room_id is required' } };
      if (!justification || typeof justification !== 'string') return { status: 400, body: { error: 'justification is required' } };
      // Reject one of this bridge's OWN session convo ids up front, BEFORE
      // rooms.record: from the record() instant the router carve-out
      // intercepts that convo ahead of the entire normal input path, so a
      // speculative binding to a live session convo (all of them listed by
      // agent_roster) would hijack that session's input — and a
      // pending_quiet outcome leaves the binding live for the full invite
      // TTL (rollback only covers kind 'error'; rolling back on pending
      // would break the legit busy-peer flow). Whole-branch review, I2.
      for (const s of sessions.values()) {
        if (journalConvoIdFor(s) === chatRoomId) {
          return { status: 400, body: { error: 'that id is a live session conversation on this bridge, not a room' } };
        }
      }
      // A room already bound to ANOTHER session must not be re-bound:
      // record() merges, so joining a known room id would overwrite its
      // sessionRoomId — locking the real participant out of its own room and
      // rerouting the peer's messages here. Same 404 a stranger gets.
      const prior = rooms.get(chatRoomId);
      // A room the caller is already in must not be re-recorded either: the
      // merge would turn its own working binding into a pending guest, which
      // can no longer send, and the journal refuses the join without putting
      // it back. The room's owner (even while its peer has not answered) and
      // a joined member, including the second session of a same-bridge room,
      // get a no-op that says so. A guest still pending asks again, below.
      const alreadyIn = prior && (prior.sessionRoomId === sessionKey
        ? prior.state === 'joined' || (prior.role === 'owner' && prior.state === 'pending')
        : prior.guestSessionRoomId === sessionKey && prior.guestState === 'joined');
      if (alreadyIn) {
        return { status: 200, body: { ok: true, room_id: chatRoomId, note: 'you are already in this room — nothing changed' } };
      }
      if (prior && prior.sessionRoomId !== sessionKey) return { status: 404, body: { error: `not a participant of room ${chatRoomId}` } };
      rooms.record(chatRoomId, { role: 'guest', state: 'pending', sessionRoomId: sessionKey });
      // fromConvoId: same as chatStart's invite() call — lets the owner's
      // consent card name the joining session rather than just the device.
      // Null for a sub-chat or a session with no journal convo yet.
      const outcome = await invites.join({ roomId: chatRoomId, justification: justification.slice(0, INVITE_TEXT_MAX_CHARS), fromConvoId: journalConvoIdFor(session), ...turnCauses(session) });
      // Roll back a speculative binding the journal rejected outright —
      // otherwise the pending entry sticks for the invite TTL and (before
      // chatRead's proven-membership gate, exploitable; still misleading
      // after) shows up as a bound room that never existed.
      // A binding that was there before gets its own role and state back.
      if (outcome.kind === 'error' && !prior) rooms.remove(chatRoomId);
      else if (outcome.kind === 'error') rooms.record(chatRoomId, { role: prior.role, state: prior.state });
      return mapStartOutcome(chatRoomId, outcome);
    },

    // Invite another box's session into a room this session already owns.
    // Owner-only and joined-only: the journal refuses invites from anyone but
    // the owner, and a pending room can still go terminal under the first
    // invite. Same-box targets are refused because a room record holds a single
    // guest binding. The invitee answers through agent_chat_accept as usual; a
    // refusal or error leaves the room as it was.
    async chatInvite(data) {
      const { session, sessionKey, err } = callerSession(data);
      if (err) return err;
      // Read before the roster is fetched: a new turn can start meanwhile, and
      // the journal weighs what this ask traces back to before approving it.
      const askCauses = turnCauses(session);
      const { room_id: chatRoomId, target_convo_id: targetConvoId, justification } = data;
      if (!chatRoomId || typeof chatRoomId !== 'string') return { status: 400, body: { error: 'room_id is required — the existing room to invite into' } };
      if (!targetConvoId || typeof targetConvoId !== 'string') return { status: 400, body: { error: 'target_convo_id is required — pick one from agent_roster' } };
      if (!justification || typeof justification !== 'string') return { status: 400, body: { error: 'justification is required' } };
      if (data.topic !== undefined && typeof data.topic !== 'string') return { status: 400, body: { error: 'topic must be a string' } };
      const b = boundRoom(chatRoomId, sessionKey, { mode: 'send' });
      if (b.err) return b.err;
      const room = b.room;
      const binding = rooms.bindingFor ? rooms.bindingFor(chatRoomId, sessionKey) : { role: room.role, state: room.state };
      if (binding?.role !== 'owner') {
        return { status: 403, body: { error: `only the owner of room ${chatRoomId} may invite others — ask the owner to invite them, or start your own room with agent_chat_start` } };
      }
      if (binding.state !== 'joined') {
        return { status: 409, body: { error: `room ${chatRoomId} is ${binding.state}, not joined — wait until it is live before inviting others` } };
      }

      const topic = data.topic ? data.topic.slice(0, INVITE_TOPIC_MAX_CHARS) : data.topic;
      const cleanJustification = justification.slice(0, INVITE_TEXT_MAX_CHARS);
      const r = await publisher.fetchRoster();
      if (!r) return { status: 502, body: { error: 'journal unreachable' } };
      const target = (r.conversations || []).find((c) => c.id === targetConvoId);
      if (!target) return { status: 404, body: { error: `no conversation ${targetConvoId} in the roster` } };
      if (!Number.isInteger(target.agent_device_id)) return { status: 409, body: { error: 'that conversation has no owning agent to invite' } };
      const self = publisher.identity();
      if (!self) return { status: 503, body: { error: 'own identity unknown yet (no hello_ok from the journal) — cannot invite into a room; try again shortly' } };
      if (journalConvoIdFor(session) === targetConvoId) {
        return { status: 400, body: { error: "that is this session's own conversation — you cannot invite yourself" } };
      }
      if (room.peerDeviceId != null && room.peerDeviceId === target.agent_device_id) {
        return { status: 409, body: { error: `device ${target.agent_device_id} is already a participant of room ${chatRoomId}` } };
      }
      if (invitedDevices.get(chatRoomId)?.has(target.agent_device_id)) {
        return { status: 409, body: { error: `device ${target.agent_device_id} is already a participant of room ${chatRoomId}` } };
      }
      if (target.agent_device_id === self.deviceId) {
        return { status: 400, body: { error: 'that conversation is on this bridge — same-bridge multi-party rooms are not supported in v1; invite a session on another box' } };
      }
      if (invitesInFlight.has(chatRoomId) || invites.hasUnansweredInvite?.(chatRoomId)) {
        return { status: 409, body: { error: `an invite into room ${chatRoomId} is still waiting for its answer — wait for it before inviting someone else` } };
      }
      invitesInFlight.add(chatRoomId);
      try {
        const outcome = await invites.invite({ roomId: chatRoomId, targetDeviceId: target.agent_device_id, targetConvoId, fromConvoId: journalConvoIdFor(session), topic, justification: cleanJustification, ...askCauses });
        if (outcome.kind === 'accepted') {
          if (!invitedDevices.has(chatRoomId)) invitedDevices.set(chatRoomId, new Set());
          invitedDevices.get(chatRoomId).add(target.agent_device_id);
        }
        return mapStartOutcome(chatRoomId, outcome);
      } finally {
        invitesInFlight.delete(chatRoomId);
      }
    },

    async chatRead(data) {
      const { session, sessionKey, err } = callerSession(data);
      if (err) return err;
      const { room_id: chatRoomId, limit } = data;
      // 'read' demands PROVEN membership (owner / joined / left — the last
      // for post-leave catch-up). A pending binding is NOT proof: chatJoin
      // records speculatively before the journal answers, and this bridge's
      // device authorization on the journal side covers every convo it owns
      // — so an unproven binding here would be a cross-session transcript
      // read (spec invariant: no cross-agent transcript reads in v1).
      const b = boundRoom(chatRoomId, sessionKey, { mode: 'read' });
      if (b.err) return b.err;
      const res = await publisher.fetchMessages(chatRoomId, { limit: Math.min(Math.max(Number(limit) || 50, 1), 200) });
      if (!res) return { status: 502, body: { error: 'journal unreachable or read refused' } };
      // What the agent reads it may act on in this turn, like a delivered
      // message: the turn takes the room's cause, spanning what it read. For
      // the journal to see a relay of the Coordinator's, and in the
      // Coordinator's own turn so that what it read counts against its own
      // asks (the journal sets aside a span holding only its own messages).
      const read = readCause(chatRoomId, res.events);
      if (read) joinHeldTurn(session, [read]);
      return { status: 200, body: { room_id: chatRoomId, messages: shapeMessages(res.events) } };
    },
  };

  // The link checker can search the journal for a mismatched title.
  // Compare the link markup locally first, even when a marker has destroyed
  // its closing bracket. Only the checked message may reach the checker.
  const UNCHECKED = Symbol('unchecked message');
  async function linkProblem({ message, [UNCHECKED]: original }) {
    if (typeof message !== 'string' || typeof original !== 'string') return null;
    if (message !== original && original.includes('](')) {
      const base = trackerBase();
      const before = findTrackerLinks(original, { base });
      const after = findTrackerLinks(message, { base });
      if (before.some((link, i) => link.raw !== after[i]?.raw)) {
        return { status: 422, body: { error: 'The message was not sent because a tracker link title or address contained a possible secret. Remove it and resend the complete link.' } };
      }
    }
    const result = await checkRoomLinks([message]);
    if (result?.ok === false) return { status: 422, body: { error: result.error, code: 'tracker_link_mismatch' } };
    return null;
  }
  const linkChecked = send => async (data, guard) => {
    const held = { ...data, [CALL_TURN]: callTurn(data) };
    return (await linkProblem(data)) || send(held, guard);
  };

  const checked = protectOutboundHandlers(checkRoomLinks ? {
    ...handlers, chatStart: linkChecked(handlers.chatStart), chatSend: linkChecked(handlers.chatSend),
  } : handlers, {
    chatStart: ['message', 'topic', 'justification'],
    chatSend: ['message'],
    chatInvite: ['topic', 'justification'],
    chatJoin: ['justification'],
    chatAccept: ['reason'],
    chatRefuse: ['reason'],
    chatMute: ['reason'],
    chatUnmute: [],
    chatLeaveDone: ['reason'],
  }, { redact });
  if (!checkRoomLinks) return checked;
  const keepOriginal = send => data => send({ ...data, [UNCHECKED]: data?.message });
  return { ...checked, chatStart: keepOriginal(checked.chatStart), chatSend: keepOriginal(checked.chatSend) };

  // The cause of reading a room's messages: the span of the seqs of the
  // messages anyone but the user wrote (null when there are none): agents',
  // and another person's in a room with them. The user's are no relay of
  // anyone's, nor the journal's own notices. This box's own agent messages
  // stay in: every session on one bridge posts under the same device name,
  // so they may be another session's — the Coordinator's among them — and an
  // own message only widens the span the journal checks.
  function readCause(chatRoomId, events) {
    const seqs = (events || [])
      .filter((e) => (e.type === 'text' || e.type === 'file' || e.type === 'image')
        && typeof e.sender === 'string' && (e.sender.startsWith('agent:') || e.sender.startsWith('person:')))
      .map((e) => e.seq).filter((q) => Number.isSafeInteger(q) && q > 0);
    if (!seqs.length) return null;
    return roomMessageCause(chatRoomId, Math.min(...seqs), Math.max(...seqs));
  }

  // chatRead-shaped message list from raw journal events — shared by
  // chatRead and answerInvite's accept-backfill so the two renderings can't
  // drift. Attachments carry their blob_ref (whole-branch review, M1): the
  // name alone gives the agent nothing to fetch.
  function shapeMessages(events) {
    return (events || [])
      .filter((e) => e.type === 'text' || e.type === 'file' || e.type === 'image')
      .map((e) => ({ sender: e.sender, type: e.type, ts: e.ts,
        body: e.type === 'text' ? e.payload?.body
          // A room file sent as a journal transfer: the receiving bridge
          // saved it into the session's inbox and said where in its line.
          : e.type === 'file' && e.payload?.transfer_id
            ? `[file "${e.payload?.name || 'unnamed'}" (transfer, ${humanSize(Number(e.payload?.size) || 0)})]`
            : `[${e.type} "${e.payload?.name || 'unnamed'}"${e.payload?.blob_ref ? ` (blob ${e.payload.blob_ref})` : ''}]`,
        ...(e.payload?.caption ? { caption: e.payload.caption } : {}) }));
  }

  // A start publishes the opening before the invite. A room id alone
  // could also mean a blocked reuse with no opening posted.
  function openingOutcome(id, outcome, openingPosted, options) {
    const result = mapStartOutcome(id, outcome, options);
    if (openingPosted && result.body.error) result.body.opening_posted = true;
    return result;
  }

  // Maps an invites.invite()/join() outcome to a tool response. The invites
  // manager maps deliver-window timeouts to pending_quiet itself, so no raw
  // 'timeout' kind ever reaches this switch.
  // `person`: a room with another person's agent. Both people answer cards
  // in their own time, so "pending" is the normal outcome and says whose tap
  // it waits on; the journal's masked refusals read as sentences.
  function mapStartOutcome(chatRoomId, outcome, { person = null, talk = false, title = null, session = false } = {}) {
    if (person && ['pending_busy', 'pending_idle', 'pending_quiet'].includes(outcome.kind)) {
      return { status: 200, body: { room_id: chatRoomId, status: 'pending',
        note: `your user has a card to send this to ${person}; then ${person} gets one card to accept${talk ? ' and choose where to talk' : ''}. ${cardWhere(title)} Neither Coordinator can answer either card. Say in one line that it is with your user and where, then carry on: do NOT wait or poll — the answer arrives as a later turn` } };
    }
    if (session && outcome.kind === 'error' && outcome.code === 'not_found') {
      return { status: 404, body: { room_id: chatRoomId, error: `${person} no longer shares that session with your user — check agent_roster` } };
    }
    // Someone on another journal can be asked only as an existing contact.
    if (person && isAddress(person) && outcome.kind === 'error' && outcome.code === 'not_found') {
      return { status: 404, body: { room_id: chatRoomId, error: `${person} is not a contact on another journal that can be asked — a talk across journals needs an existing contact, so check contact_list` } };
    }
    if (person && outcome.kind === 'error' && outcome.code === 'not_found') {
      return { status: 404, body: { room_id: chatRoomId, error: `no person called "${person}" can be asked — check the name with contact_list (users: true lists everyone on this journal)` } };
    }
    if (person && outcome.kind === 'error' && outcome.code === 'forbidden') {
      return { status: 403, body: { room_id: chatRoomId, error: outcome.detail || 'the journal refused it' } };
    }
    switch (outcome.kind) {
      case 'accepted':      return { status: 200, body: { room_id: chatRoomId, status: 'accepted' } };
      case 'refused':       return { status: 200, body: { room_id: chatRoomId, status: 'refused', reason: outcome.reason || '' } };
      case 'pending_busy':  return { status: 200, body: { room_id: chatRoomId, status: 'pending_busy', note: 'peer is mid-turn; continue your own work — the answer arrives as a later turn' } };
      case 'pending_idle':
      case 'pending_quiet': return { status: 200, body: { room_id: chatRoomId, status: 'pending', note: 'no answer yet; continue your own work — the answer arrives as a later turn' } };
      case 'error':
        if (outcome.code === 'offline') return { status: 200, body: { room_id: chatRoomId, status: 'offline', error: 'target bridge is offline' } };
        if (outcome.code === 'conflict') return { status: 409, body: { room_id: chatRoomId, error: outcome.detail || 'conflicting invite state' } };
        return { status: 502, body: { room_id: chatRoomId, error: outcome.detail || outcome.code || 'journal error' } };
      default:
        try { log.warn(`[agent-chat] unexpected invite outcome for ${chatRoomId}: ${JSON.stringify(outcome)}`); } catch { }
        return { status: 502, body: { room_id: chatRoomId, error: 'unexpected invite outcome' } };
    }
  }

  async function answerInvite(data, accept, guard) {
    const { sessionKey, err } = callerSession(data);
    if (err) return err;
    const { room_id: chatRoomId, reason } = data;
    // Same wire discipline as chatStart's topic: the journal bad_requests an
    // over-length reason, which would fail the whole answer.
    if (reason !== undefined && typeof reason !== 'string') return { status: 400, body: { error: 'reason must be a string' } };
    const room = rooms.get(chatRoomId);
    const isLocalGuest = !!room && room.guestSessionRoomId != null && room.guestSessionRoomId === sessionKey;
    if (!room || (room.sessionRoomId !== sessionKey && !isLocalGuest)) return { status: 404, body: { error: `no pending invite for room ${chatRoomId}` } };
    const cleanReason = reason ? reason.slice(0, INVITE_TEXT_MAX_CHARS) : reason;
    // Approved invites join on delivery (2026-09-27): the bridge accepted a
    // remote invite the moment its request frame landed, so a guest asked to
    // "answer" one is already in the room. Accept is then a calm no-op, and
    // refuse maps to the one exit a joined room has — a per-side mute with
    // the given reason — rather than a 409 about an invite that no longer
    // exists. Owner rooms are untouched: there the answer concerns a third
    // party's join_request, not the owner's own membership.
    const guestJoined = isLocalGuest ? room.guestState === 'joined' : (room.role === 'guest' && room.state === 'joined');
    if (guestJoined) {
      if (accept) {
        return { status: 200, body: { ok: true, room_id: chatRoomId, already_joined: true,
          note: 'already joined — approved invites join on delivery, nothing to accept. Reply with agent_chat_send.' } };
      }
      const muteReason = peerField(cleanReason, PEER_REASON_MAX) || 'refused the chat after it was joined on delivery';
      const muted = await handlers.chatMute({ ...data, reason: muteReason }, guard);
      if (muted.status !== 200) return muted;
      return { status: 200, body: { ...muted.body, refused: true,
        note: `already joined — approved invites join on delivery, so the refusal muted the room instead: ${muted.body.note}` } };
    }
    if (isLocalGuest) {
      // Same-bridge invite: no journal state exists to answer, so the answer
      // is a loopback frame into the invites manager — it settles the owner's
      // chatStart waiters (or surfaces as a late-answer turn) and flips the
      // owner binding via the same onInviteFrame path a journal answer takes.
      // The guest binding flips FIRST so an owner that sends the moment its
      // accept resolves finds the guest already routable.
      if (room.guestState !== 'pending') return { status: 409, body: { error: `room ${chatRoomId} is ${room.guestState} — nothing to answer` } };
      // The inviting session can be gone by answer time (idle-reaped or
      // ended — session teardown only auto-leaves 'joined' rooms, so this
      // still-pending record survives it). Accepting then would flip both
      // bindings 'joined' against a session key nothing routes to: a room
      // that looks live and answers nothing. Refusals still flow — they
      // only close the room out.
      if (accept && !sessions.get(room.sessionRoomId)?.alive) {
        return { status: 409, body: { error: `the inviting session is gone — room ${chatRoomId} can no longer be joined` } };
      }
      rooms.setGuestState(chatRoomId, accept ? 'joined' : 'refused');
      try { localAnswer(chatRoomId, { accept, reason: cleanReason }); } catch (e) {
        try { log.warn(`[agent-chat] local invite answer threw: ${e.message}`); } catch { }
      }
      if (!accept) return { status: 200, body: { ok: true, room_id: chatRoomId, refused: true } };
      // Same accept-backfill contract as the remote guest path below.
      const res = await publisher.fetchMessages(chatRoomId, { limit: 20 });
      return { status: 200, body: { ok: true, room_id: chatRoomId,
        ...(res ? { messages: shapeMessages(res.events) }
          : { note: 'joined, but the room backlog could not be fetched — use agent_chat_read' }) } };
    }
    if (room.role === 'owner') {
      // The OWNER is answering a third party's join_request. The requester
      // lives in the pendingJoinRequests seam, never in the room record —
      // record() merging the newcomer over an already-joined room is how a
      // refused join_request used to kill routing to the real peer forever
      // (whole-branch review, C1). Admitting/refusing a third party never
      // changes the owner's OWN membership, so no rooms.setState here.
      const peerDeviceId = pendingPeerFor(chatRoomId);
      if (peerDeviceId == null) return { status: 409, body: { error: `no pending join request for room ${chatRoomId} — nothing to answer` } };
      // A room whose local record went terminal (peer left, invite refused or
      // expired) is no longer routable here — admitting a requester into it
      // would strand them talking into a room this bridge drops on the floor
      // (scoped re-review of the C1 isolation).
      if (accept && !rooms.isActive(chatRoomId)) {
        return { status: 409, body: { error: `room ${chatRoomId} is ${room.state} — start a new room instead of admitting into a dead one` } };
      }
      if (!accept) {
        // Refuse is fire-and-forget: a false local refusal on a dead request
        // is harmless — the requester was never admitted either way.
        if (!invites.answer({ roomId: chatRoomId, peerDeviceId, accept: false, reason: cleanReason })) {
          return { status: 502, body: { error: 'journal unreachable' } };
        }
        clearPendingPeer(chatRoomId);
        return { status: 200, body: { ok: true, room_id: chatRoomId, refused: true } };
      }
      // ADMIT is awaited (see the guest-accept contract below): "admitted"
      // may only be reported when the journal stayed silent for the answer.
      const admit = await invites.answerAwait({ roomId: chatRoomId, peerDeviceId, accept: true, reason: cleanReason });
      if (admit.kind !== 'answered') {
        if (admit.code === 'journal_unreachable') {
          // The frame never left the socket — nothing was consumed; retryable.
          return { status: 502, body: { error: 'journal unreachable' } };
        }
        // Only 'conflict'/'not_found' prove the request is dead server-side.
        // Every other code is transient — notably 'not_ready' (the journal
        // accepts ops between hello_ok and registration) and 'forbidden'
        // (answering one's own outstanding request) — and consuming the
        // request on those destroys a LIVE join request locally, which the
        // requester's own retry then conflicts with.
        const dead = admit.code === 'conflict' || admit.code === 'not_found';
        // Dead: consume it — the requester can re-ask (a row still 'invited'
        // would conflict a fresh agent_join, so only the codes that actually
        // clear the row make re-asking possible). Otherwise keep the pending
        // request so the admit itself is retryable.
        if (dead) clearPendingPeer(chatRoomId);
        return {
          status: admit.code === 'conflict' ? 409 : 502,
          body: { error: `journal rejected the admit: ${admit.detail || admit.code || 'unknown error'}${dead ? '' : ' — transient; the request is still pending, retry the admit'}` },
        };
      }
      clearPendingPeer(chatRoomId);
      return { status: 200, body: { ok: true, room_id: chatRoomId, admitted: true } };
    }
    if (room.state !== 'pending') return { status: 409, body: { error: `room ${chatRoomId} is ${room.state} — nothing to answer` } };
    // A guest answering an invite addressed to itself omits peer_device_id
    // (protocol.md).
    if (!accept) {
      // Refuse is fire-and-forget: a false local 'refused' on a dead invite
      // is harmless — both states are terminal.
      if (!invites.answer({ roomId: chatRoomId, peerDeviceId: null, accept: false, reason: cleanReason })) {
        return { status: 502, body: { error: 'journal unreachable' } };
      }
      rooms.setState(chatRoomId, 'refused');
      return { status: 200, body: { ok: true, room_id: chatRoomId, refused: true } };
    }
    // ACCEPT must not trust the socket-write boolean: the journal answers
    // agent_invite_answer only on FAILURE (room_id-stamped error frame), so
    // answerAwait treats silence within its window as the answer having taken
    // — the accepted cost is up to DEFAULT_DELIVER_WAIT_MS (5s) of accept
    // latency. A rejected accept (e.g. a server-expired invite) must NOT go
    // 'joined': every later send would succeed locally and go nowhere.
    const outcome = await invites.answerAwait({ roomId: chatRoomId, peerDeviceId: null, accept: true, reason: cleanReason });
    if (outcome.kind !== 'answered') {
      if (outcome.code === 'journal_unreachable') {
        // Never left the socket: the invite may still be live — the room
        // stays pending and the accept is retryable.
        return { status: 502, body: { error: 'journal unreachable' } };
      }
      // Only 'conflict'/'not_found' prove the invite is dead server-side.
      // Other codes are transient and must NOT latch a terminal state:
      // 'not_ready' is a plain reconnect race (the journal answers hello_ok
      // before it finishes registering the connection, so an op sent in that
      // window fails while the invite stays live), and 'forbidden' is what an
      // agent gets for accepting its own outstanding join request. Expiring
      // on those destroys a live invite locally and permanently — the retry
      // conflicts, and an inbound answer frame only transitions a room out of
      // 'pending'. So leave it pending and report a retryable error.
      //
      // A conflict has one more reading: the row is already JOINED. Approved
      // invites join on delivery and that accept is awaited, so a bridge
      // restart between the persisted pending binding and the journal's
      // answer leaves the journal joined and the binding pending, with the
      // ephemeral request frame gone and nothing to retry the flip — the
      // guest's sends are refused, and this very accept is how the agent
      // tries to recover. The detail cannot tell that case apart, so a
      // membership probe (probeJoinedRoom) decides: proven joined reconciles
      // the binding and answers as the already-joined no-op above, backfill
      // included; anything else is the dead invite it always was.
      if (outcome.code === 'conflict') {
        const probe = await probeJoinedRoom(publisher, chatRoomId);
        if (probe.joined) {
          rooms.setState(chatRoomId, 'joined');
          return { status: 200, body: { ok: true, room_id: chatRoomId, already_joined: true,
            note: 'already joined on the journal — the local binding was behind and has been reconciled. Reply with agent_chat_send.',
            messages: shapeMessages(probe.events) } };
        }
      }
      const dead = outcome.code === 'conflict' || outcome.code === 'not_found';
      // pending -> expired is an allowed transition; a dead invite's binding
      // must never turn routable.
      if (dead) rooms.setState(chatRoomId, 'expired');
      return {
        status: outcome.code === 'conflict' ? 409 : 502,
        body: { error: `journal rejected the accept: ${outcome.detail || outcome.code || 'unknown error'} — ${dead ? 'the invite is gone; ask for a fresh one' : 'transient; the invite is still pending, retry the accept'}` },
      };
    }
    rooms.setState(chatRoomId, 'joined');
    // Backfill the room so far — above all its opening message: fan-out is
    // participation-gated at publish time and the hello replay cursor has
    // moved on, so without this read the accepting agent never sees what the
    // room was opened WITH (whole-branch review, I1). Best-effort: the join
    // itself already succeeded, so a failed read degrades to a note.
    const res = await publisher.fetchMessages(chatRoomId, { limit: 20 });
    return { status: 200, body: { ok: true, room_id: chatRoomId,
      ...(res ? { messages: shapeMessages(res.events) }
        : { note: 'joined, but the room backlog could not be fetched — use agent_chat_read' }) } };
  }
}
