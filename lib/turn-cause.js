// What started a session's turn. The bridge records it when a turn begins —
// the user's message, a tap or reply on a tracker item, a routine firing, a
// room message, a spawn outcome, a reminder — and sends it as `causes` on the
// asks the agent makes during that turn, so the journal can check an ask
// against the thing that actually prompted it rather than taking the agent's
// word for it. Pure helpers only: index.js and the turn routers own the
// session state and call these to build, merge and read it.

import { isIntegrationComment, isIntegrationItem, isIntegrationSource, markerIntegrationSource } from './integration-text.js';
// Every turn start and end moves the session's status generation, so a
// background-work scan begun before it is discarded (lib/background-scan.js).
import { noteTurnBoundary } from './background-scan.js';

// The shared vocabulary with the journal. A kind the journal does not know is
// a bug here, not data, so cause() throws on one rather than sending it.
export const CAUSE_KINDS = [
  'user_message', 'item_reply', 'item_tap', 'routine', 'spawn_outcome',
  'room_message', 'reminder', 'carry_on', 'alert', 'handoff', 'other',
  // A tap on a button an integration wrote (a script, a CI job, a monitor).
  // Never carries the user's authority; the journal re-checks the item too.
  'integration',
];
const KIND_SET = new Set(CAUSE_KINDS);

// One turn can be started by several things at once (queued messages flushed
// together, a batch of room messages); the journal only needs enough to find
// the one that matters, so the list is capped rather than grown without bound.
export const CAUSES_MAX = 8;
// A ref is an id, never prose; the cap keeps a peer-supplied id (a room id,
// a routine name) from blowing up every ask the turn makes.
export const CAUSE_REF_MAX = 200;

export function cause(kind, ref = null) {
  if (!KIND_SET.has(kind)) throw new Error(`unknown cause kind: ${kind}`);
  const c = { kind };
  if (ref != null) c.ref = String(ref).slice(0, CAUSE_REF_MAX);
  c.at = Date.now();
  return c;
}

export function userMessageCause(convoId, seq) {
  return cause('user_message', `${convoId}:${seq}`);
}

// The label the user tapped, if the comment is a one-tap reply, or null for
// typed words. It lives on the COMMENT (`comment.action`, or
// `comment.meta.action` from a journal a version behind); lib/items-turn.js
// renders the same label in the turn text. The marker's own `payload.action`
// is the event verb ('commented', 'created'…), a string on every marker, so it
// cannot tell a tap from a typed reply.
export function tappedAction(comment) {
  if (!comment || typeof comment !== 'object') return null;
  if (typeof comment.action === 'string' && comment.action.trim()) return comment.action;
  const meta = comment.meta;
  if (meta && typeof meta === 'object' && typeof meta.action === 'string' && meta.action.trim()) return meta.action;
  return null;
}

// Whether an integration made this marker, not the owner: it filed the item or
// wrote the comment. The owner's reply or tap on its item is the owner's act.
export function isIntegrationMarker(payload) {
  if (!markerIntegrationSource(payload)) return false;
  if (payload.comment) return isIntegrationComment(payload.comment) && !tappedAction(payload.comment);
  return isIntegrationItem(payload);
}

// Every label of a multi-select answer (the user ticked several and sent
// them together): `comment.selected`, or `comment.meta.selected` from a
// journal a version behind. null on a one-tap answer and on typed words;
// tappedAction is then the first label.
export function selectedActions(comment) {
  if (!comment || typeof comment !== 'object') return null;
  const list = Array.isArray(comment.selected) ? comment.selected : (Array.isArray(comment.meta?.selected) ? comment.meta.selected : null);
  if (!list) return null;
  const labels = list.filter((a) => typeof a === 'string' && a.trim());
  return labels.length ? labels : null;
}

// ref `item:<num>@<created_at>` names the exact comment the journal can look
// up (the item number plus the comment's created_at, in ms, as item_get prints
// it). Without both there is nothing to look up, so there is no cause.
export function itemCause(payload) {
  if (!payload || typeof payload !== 'object') return null;
  // Another agent session's comment is not the user's reply or tap, so it
  // starts a turn with no verifiable user cause.
  if (payload.agent_comment === true) return null;
  const num = payload.num;
  const createdAt = payload.comment?.created_at;
  if (!Number.isInteger(num) || typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null;
  const d = new Date(createdAt);
  if (Number.isNaN(d.getTime())) return null;
  const ref = `item:${num}@${d.toISOString()}`;
  // A comment an integration wrote is never the user's reply.
  if (tappedAction(payload.comment) == null) {
    return cause(isIntegrationSource(payload.comment?.source) ? 'integration' : 'item_reply', ref);
  }
  // A tap that chose a label an integration wrote: the label is outside
  // text, so the tap is not the user's approval of it. Keyed on the item as
  // well as the comment, so it fails closed.
  if (isIntegrationSource(payload.source) || isIntegrationSource(payload.comment?.source)) return cause('integration', ref);
  return cause('item_tap', ref);
}

// firedAt is the journal's own ISO string, passed through untouched so the
// journal matches it byte for byte against its fire log.
export function routineCause({ name, firedAt } = {}) {
  return cause('routine', `routine:${name}@${firedAt}`);
}

export function spawnOutcomeCause(requestId) {
  return cause('spawn_outcome', `spawn:${requestId}`);
}

const isSeq = (n) => Number.isSafeInteger(n) && n > 0;

// ref `room:<id>@<seq>` names one room message, `room:<id>@<from>-<to>` the
// messages of one room a turn took together (the journal looks up which of
// them the Coordinator had a hand in, so a batch is one cause, not one per
// message); bare `room:<id>` when the seqs are unknown, which the journal
// reads as "any message of that room" (a same-bridge room's direct hand-off
// names its message by roomIdemCause instead).
export function roomMessageCause(roomId, fromSeq = null, toSeq = fromSeq) {
  if (!isSeq(fromSeq)) return cause('room_message', `room:${roomId}`);
  const to = isSeq(toSeq) && toSeq > fromSeq ? toSeq : fromSeq;
  return cause('room_message', to === fromSeq ? `room:${roomId}@${fromSeq}` : `room:${roomId}@${fromSeq}-${to}`);
}

// The key a same-bridge room message was published under (the publish's
// `idem_key`), which the journal can resolve to the message's seq. A key of
// any other shape is not trusted as a ref.
export const ROOM_IDEM_RE = /^[A-Za-z0-9_-]{8,64}$/;
// Most `#idem` causes one room adds to a turn; past it the room falls back to
// the bare cause, which covers every message of the room.
export const ROOM_IDEM_CAUSES_MAX = 8;

// ref `room:<id>#<idem>` names the one room message published under `idem`,
// for a message handed over directly (same-bridge room), which has no seq.
// An unusable key gives the bare room cause.
export function roomIdemCause(roomId, idem) {
  if (typeof idem !== 'string' || !ROOM_IDEM_RE.test(idem)) return roomMessageCause(roomId);
  return cause('room_message', `room:${roomId}#${idem}`);
}

// The cause of one delivered room frame: by its seq when it has one (a
// journal frame), else by its idem (a same-bridge hand-off), else bare.
export function roomFrameCause(roomId, seq, idem) {
  return isSeq(seq) ? roomMessageCause(roomId, seq) : roomIdemCause(roomId, idem);
}

// The causes of a batch of room messages ({roomId, seq?, idem?}), per room:
// the messages with a seq give one cause spanning their seqs; a message with
// an idem and no seq gives its own `#idem` cause; a message with neither (or
// more than ROOM_IDEM_CAUSES_MAX idem messages) makes the room's cause the
// bare one alone, which covers every message of the room.
// -> Map roomId -> [cause], rooms in the order their first message came.
export function roomBatchCauses(msgs) {
  const byRoom = new Map();
  for (const m of msgs || []) {
    if (!m?.roomId) continue;
    const r = byRoom.get(m.roomId) || { min: null, max: null, idems: [], unknown: false };
    if (isSeq(m.seq)) {
      r.min = r.min == null ? m.seq : Math.min(r.min, m.seq);
      r.max = r.max == null ? m.seq : Math.max(r.max, m.seq);
    } else if (typeof m.idem === 'string' && ROOM_IDEM_RE.test(m.idem)) {
      if (!r.idems.includes(m.idem)) r.idems.push(m.idem);
    } else {
      r.unknown = true;
    }
    byRoom.set(m.roomId, r);
  }
  return new Map([...byRoom].map(([roomId, r]) => {
    if (r.unknown || r.idems.length > ROOM_IDEM_CAUSES_MAX) return [roomId, [roomMessageCause(roomId)]];
    const list = r.min == null ? [] : [roomMessageCause(roomId, r.min, r.max)];
    for (const idem of r.idems) list.push(roomIdemCause(roomId, idem));
    return [roomId, list];
  }));
}

// A Coordinator carry-on names the journal's record of it (`carry_on_id`,
// relayed with the RPC), so the journal can follow it back to the
// Coordinator's own turn. Without an id (a journal that predates it) the
// kind alone, which the journal refuses to vouch for.
export const CARRY_ON_ID_RE = /^co_[0-9a-f]{16}$/;
export function carryOnCause(carryOnId = null) {
  return cause('carry_on', typeof carryOnId === 'string' && CARRY_ON_ID_RE.test(carryOnId) ? `carry_on:${carryOnId}` : null);
}

// A spawned session's opening turn: the harness started it, with the task
// of the journal's spawn `spawnId` (relayed with the start RPC). `other`,
// which never carries the user's authority, with the spawn as its ref so the
// journal can follow the child's asks back to whoever asked for the spawn.
// An older journal sends no id: then `other` alone.
const SPAWN_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
export function spawnedCause(spawnId = null) {
  return cause('other', typeof spawnId === 'string' && SPAWN_ID_RE.test(spawnId) ? `spawned:${spawnId}` : null);
}

// A turn the bridge starts on its own account (crash recovery, a restart
// note): `other` with ref `bridge:<what>`. Not `carry_on`, which without an id
// reads to the journal as a Coordinator carry-on it cannot check. The journal
// follows an `other` ref only for `truncated` and `spawned:<id>`, so this
// names the origin for a reader and vouches for nothing.
export function bridgeCause(what) {
  return cause('other', `bridge:${String(what).replace(/[^A-Za-z0-9_-]/g, '_')}`);
}

// reminder / alert / handoff / other: nothing the journal could look up, so
// the kind alone.
export function plainCause(kind) {
  return cause(kind);
}

// Lists (or single causes) -> one list: flattened one level, falsy and
// malformed entries dropped, deduped by kind+ref keeping the first, capped.
// Past the cap the last slot becomes `other`/`truncated`: a dropped cause may
// have been the untrusted one, so the cut must never read as a cleaner turn.
// null when nothing is left, so "no causes" has exactly one shape.
export function mergeCauses(lists) {
  const out = [];
  const seen = new Set();
  for (const entry of Array.isArray(lists) ? lists : []) {
    for (const c of Array.isArray(entry) ? entry : [entry]) {
      if (!c || typeof c !== 'object' || !KIND_SET.has(c.kind)) continue;
      const key = `${c.kind}\0${c.ref ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (out.length >= CAUSES_MAX) {
        out.length = CAUSES_MAX - 1;
        out.push(cause('other', 'truncated'));
        return out;
      }
      out.push(c);
    }
  }
  return out.length ? out : null;
}

// A turn already on the session gaining more causes (an iv prompt seam
// clears busy but keeps the turn; mid-turn input joins it): merged, never
// replaced, and a side with no causes counts as `other` — what started it is
// unknown, which must never make the turn look more trusted than it was.
export function mergeTurnCauses(existing, incoming) {
  return mergeCauses([
    mergeCauses([existing]) ?? [plainCause('other')],
    mergeCauses([incoming]) ?? [plainCause('other')],
  ]);
}

// mergeTurnCauses into the session's turn, keeping its start time; a
// session with no turn gets one, its unknown start counted as `other`.
export function mergeIntoTurn(session, incoming) {
  const turn = session.currentTurn;
  if (!isUsersOwn(mergeCauses([incoming]))) forgetInputRead(session);
  if (turn) turn.causes = mergeTurnCauses(turn.causes, incoming);
  else session.currentTurn = { causes: mergeTurnCauses(null, incoming), startedAt: Date.now() };
}

// Merge causes from inputs delivered together. An unknown input still
// contributed to the turn and cannot inherit authority from a known one.
export function mergeInputCauses(inputs) {
  return mergeCauses(inputs.map((input) => mergeCauses([input]) ?? plainCause('other')));
}

// The causes of a session's queued entries, for the turn that flushes them.
export function queueCauses(queued) {
  return mergeInputCauses((queued || []).map((entry) => entry?.cause));
}

// A queued or resume-held message (a blocks array) keeps the causes of the
// send that queued it, for queueCauses to merge when the queue flushes as one
// turn. Non-enumerable, like lib/queue-flush.js's journal-origin mark, so it
// never leaks into a stdin frame or a debug dump and rides wherever the same
// array object goes. No causes leaves the entry as it was.
export function tagCauses(entry, causes) {
  const list = mergeCauses([causes]);
  if (!list || !entry || typeof entry !== 'object') return entry;
  try {
    Object.defineProperty(entry, 'cause', { value: list, enumerable: false, writable: true, configurable: true });
  } catch { /* frozen/exotic: the flush simply has no cause for it */ }
  return entry;
}

// The kinds that are the user's own act: a message they typed or spoke, a
// typed reply or a one-tap answer on a tracker item.
const USERS_OWN_KINDS = new Set(['user_message', 'item_reply', 'item_tap']);

// True when every cause is the user's own act and there is at least one. A
// turn, or a queued entry, with no causes is not the user's: what started it
// is unknown.
export function isUsersOwn(causes) {
  return Array.isArray(causes) && causes.length > 0 && causes.every((c) => USERS_OWN_KINDS.has(c?.kind));
}

// A request of the other person of a people chat, `<convo>:<seq>`
// (lib/people-chat-turns.js). The bridge's own refs of this kind have a prefix.
const PEER_REF = /^(?!bridge:|spawned:)\S+:\d+$/;
export const isPeerRequest = causes => Array.isArray(causes) && causes.some(c => c?.kind === 'other' && PEER_REF.test(c.ref ?? ''));

// What the bridge queues to take up a turn that was cut off: a carry-on, one
// of its own turns, or one that says nothing about what started it.
export const takesUp = causes => !causes?.length || causes.some(c => c?.kind === 'carry_on' || (c?.kind === 'other' && c.ref?.startsWith('bridge:')));

// In a people chat, a turn on the other person's request allows less than the
// person's own (lib/people-chat-limit.js), so neither ever joins the other.
const peersMustPart = (session, batch) => !!session?.peopleChat && (session.busy || !!session.currentTurn)
  && (session.peopleChat.by === 'peer' || batch.some(entry => isPeerRequest(entry?.cause)));

// A reply or tap on a tracker item that must start a turn of its own (the
// Coordinator's: the journal lets some of its actions through only in a turn
// the user started, and counts a turn that anything else had a hand in as
// not the user's). The mark rides on the queued blocks array, non-enumerable
// like the causes, so it follows the entry through the queue.
const OWN_TURN_KEY = '_ownTurn';
export function markOwnTurn(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  try {
    Object.defineProperty(entry, OWN_TURN_KEY, { value: true, enumerable: false, writable: true, configurable: true });
  } catch { /* frozen/exotic: the entry goes the usual way */ }
  return entry;
}
export function isOwnTurn(entry) {
  return !!(entry && entry[OWN_TURN_KEY]);
}

// Whether the session has a turn open that anything but the user started.
// A turn paused at a prompt has cleared busy but is still open, and input
// sent now would join it (beginOrJoinTurn), so the open turn record counts
// as well as busy. A busy session with no turn record has an unknown start.
export function inTurnNotUsersOwn(session) {
  if (!session?.busy && !session?.currentTurn) return false;
  return !isUsersOwn(session.currentTurn?.causes);
}

// Whether a batch holding an own-turn entry must wait: it may join an open
// turn only when that turn is the user's own too. A batch with no such
// entry is never held by this rule, except around another person's request.
export function ownTurnMustWait(session, batch) {
  if (!Array.isArray(batch)) return false;
  if (peersMustPart(session, batch)) return true;
  // Nor do questions asked at different levels (lib/people-chat-turns.js).
  if (session?.peopleChat && session._chatParts?.(batch)) return true;
  if (!batch.some(isOwnTurn)) return false;
  return inTurnNotUsersOwn(session);
}

// How many leading entries of `queue` (at most `limit`) one flush may send
// when the queue holds an own-turn entry: the leading run of entries that
// are all the user's own, or all not. So a tap that waited out a turn starts
// one made only of the user's own input, and a reminder or another agent's
// comment queued beside it goes in a turn before or after. A queue with no
// own-turn entry keeps `limit`.
export function ownTurnBatchSize(queue, limit = Array.isArray(queue) ? queue.length : 0) {
  if (!Array.isArray(queue)) return 0;
  const n = Math.min(limit, queue.length);
  if (n <= 1 || !queue.slice(0, n).some(isOwnTurn)) return n;
  const first = isUsersOwn(queue[0]?.cause);
  let i = 1;
  while (i < n && isUsersOwn(queue[i]?.cause) === first) i++;
  return i;
}

export function beginTurn(session, causes) {
  session.lastTurnCauses = null;
  session.currentTurn = { causes: mergeCauses([causes]), startedAt: Date.now() };
  noteTurnBoundary(session);
}

// The turn seam for anything about to make the session busy (sendToSession,
// and the raw tool_result writes that answer a question or approve a plan):
// call it BEFORE setting busy. A session with no turn begins one with these
// causes; one that already holds a turn only gains them (mergeIntoTurn) —
// always when the session is idle (an iv prompt seam clears busy but keeps
// the turn), and when busy only if there are causes to add. True when this
// call began the turn, so a failed dispatch knows the turn is its to end.
export function beginOrJoinTurn(session, causes) {
  const turnStarts = !session.busy;
  const began = turnStarts && !session.currentTurn;
  if (began) beginTurn(session, causes);
  else if (turnStarts || causes) mergeIntoTurn(session, causes);
  // Input with no cause written into a running turn: not known to be the user's.
  else forgetInputRead(session);
  return began;
}

// Causes for a turn that must already be running (an iv plan hook it is
// blocked on, say): merged into it, and nothing else. Unlike mergeIntoTurn,
// a session with no turn is left with none. A hook can outlive its turn (an
// interrupted turn's pending decision lingers until its timeout), and a turn
// created for it here would never be ended by agent output, so the next
// room message or routine send would merge into it and inherit these
// causes. True when they were merged.
export function joinHeldTurn(session, causes) {
  if (!session?.currentTurn) return false;
  if (!mergeCauses([causes])) {
    forgetInputRead(session);
    return false;
  }
  mergeIntoTurn(session, causes);
  return true;
}

export function endTurn(session) {
  // Kept for a reply flushed just after the turn ended (print mode's plan
  // text): it still belongs to that turn. A new turn replaces it.
  if (session.currentTurn) session.lastTurnCauses = session.currentTurn.causes;
  session.currentTurn = null;
  noteTurnBoundary(session);
}

export function causesForAsk(session) {
  return session?.currentTurn?.causes ?? null;
}

// The last input the agent has read in this turn, kept while it is the user's
// own. It lives on the turn record, so it dies with the turn, and anything not
// the user's merged into the turn afterwards drops it.
function forgetInputRead(session) {
  if (session?.currentTurn) delete session.currentTurn.userInputRead;
}

// The agent has read a message steered into the running turn (written is not
// enough). One that is not wholly the user's, or a turn another person
// started, leaves nothing recorded.
export function noteInputRead(session, causes) {
  const turn = session?.currentTurn;
  if (!turn) return;
  const list = mergeCauses([causes]);
  if (!session.foreignTurn && isUsersOwn(list)) turn.userInputRead = list;
  else forgetInputRead(session);
}

// The causes of a memory write. A rule the user states in reply to a running
// turn is the user's, whatever started that turn, so once the agent has read
// their message its causes stand for the write. Not in a turn that holds an
// integration's text (a script, a CI job, a monitor), where a short reply
// could pass that text off as the user's rule. A reply on an item an
// integration filed carries such text under the user's own kind, and only the
// journal knows who filed an item, so the turn's other item causes go along
// for it to check. A cut list may have lost the cause that mattered, so it is
// sent whole. Every other ask keeps the whole turn's (causesForAsk).
export function causesForMemoryWrite(session) {
  const all = causesForAsk(session);
  const read = session?.currentTurn?.userInputRead;
  if (!read || session.foreignTurn || all.some((c) => c.kind === 'integration' || c.ref === 'truncated')) return all;
  return mergeCauses([read, all.filter((c) => c.kind === 'item_reply' || c.kind === 'item_tap')]);
}

// What started the turn a reply belongs to, for the reply's own journal
// event (`payload.turn_causes`): kind and ref only, no timestamps. Clients
// use it to tell a reply to the user's message (or tap) from a reply to a
// room message, routine or alert, and to group the replies under the user
// message they answer (`user_message` ref `<convo>:<seq>`). A reply flushed
// just after its turn ended takes that turn's causes. null when the session
// has had no turn.
export function replyTurnCauses(session) {
  const causes = session?.currentTurn?.causes ?? session?.lastTurnCauses;
  if (!Array.isArray(causes) || !causes.length) return null;
  return causes.map((c) => (c.ref != null ? { kind: c.kind, ref: c.ref } : { kind: c.kind }));
}

// --- Which requests a relayed answer belongs under (display only) ---
//
// A session asked by the user often asks another session in a room and
// relays the answer when it comes back. That answer's turn was started by a
// room message, so its causes do not name the user's message and a client
// cannot show it under the request it answers. The bridge therefore
// remembers, per room, which user messages the session last wrote into the
// room about, and sends them on the reply's journal event as
// `payload.relayed_for`: a list of `<convo>:<seq>` refs.
//
// A room lasts as long as its two conversations, so a request must not stay
// attached to it for good: each remembered request keeps the time of its
// user message and whether the room has answered it, and stops counting
// RELAYED_AWAIT_MS after the message when no answer came, or
// RELAYED_FOLLOW_UP_MS after it once one has (lib/agent-rooms.js).
//
// These refs are for showing a reply in the right place and for nothing
// else. They are never causes: a `user_message` cause tells the journal the
// user started the turn, and a turn a room message started must never read
// that way. So nothing here builds a cause, writes to a turn, or is read by
// causesForAsk, isUsersOwn or anything that decides what a turn may do.

// Most refs one reply carries, and one room remembers.
export const RELAYED_FOR_MAX = 8;
// How long after the user's message a room's first answer is still relayed
// for it: long enough for work that runs overnight.
export const RELAYED_AWAIT_MS = 48 * 60 * 60 * 1000;
// How long after the user's message more answers and follow-ups still
// belong to it, once the room has answered. Past it the room's traffic is
// ordinary back-and-forth again.
export const RELAYED_FOLLOW_UP_MS = 6 * 60 * 60 * 1000;

const USER_MESSAGE_REF_RE = /^[^\s:]{1,128}:[1-9][0-9]{0,15}$/;
const ROOM_CAUSE_REF_RE = /^room:([^@#\s]+)/;

const isTime = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;

// Adds each usable {ref, at} of `entries` that belongs to the conversation
// and is not there yet.
function addRequests(out, entries, prefix) {
  for (const e of Array.isArray(entries) ? entries : []) {
    const ref = e?.ref;
    if (typeof ref !== 'string' || !USER_MESSAGE_REF_RE.test(ref) || !isTime(e.at)) continue;
    if (!ref.startsWith(prefix) || out.some((x) => x.ref === ref)) continue;
    out.push({ ref, at: e.at });
  }
}

// The newest RELAYED_FOR_MAX of `entries`, oldest first. The sort is stable,
// so entries of the same time keep their order.
const newest = (entries) => [...entries].sort((a, b) => a.at - b.at).slice(-RELAYED_FOR_MAX);

const ownRequests = (causes) => causes.filter((c) => c?.kind === 'user_message').map((c) => ({ ref: c.ref, at: isTime(c.at) ? c.at : Date.now() }));

// The room a `room_message` cause names, or null.
export function causeRoomId(c) {
  if (c?.kind !== 'room_message' || typeof c.ref !== 'string') return null;
  return ROOM_CAUSE_REF_RE.exec(c.ref)?.[1] ?? null;
}

// The rooms whose messages had a hand in starting a turn, each once.
export function causeRoomIds(causes) {
  const out = [];
  for (const c of Array.isArray(causes) ? causes : []) {
    const id = causeRoomId(c);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

// The user messages of conversation `convoId` a turn is about, as
// [{ref, at}] (`at`: when the user's message came): the ones that started
// it, and the ones still remembered for each room whose message started it
// (`requestsFor(roomId)` -> [{ref, at}]), so a follow-up question asked
// while relaying stays under the same request. For remembering against a
// room the session writes into during that turn; never for the turn's
// causes. Refs of any other conversation are dropped: a reply is only ever
// shown under a request of its own conversation. The newest RELAYED_FOR_MAX
// are kept, by when the user's message came; of two at the same time, one
// that started the turn outlasts a remembered one.
export function turnRequestRefs(causes, { convoId, requestsFor = null } = {}) {
  const out = [];
  if (typeof convoId !== 'string' || !convoId) return out;
  const prefix = `${convoId}:`;
  const list = Array.isArray(causes) ? causes : [];
  const own = [];
  addRequests(own, ownRequests(list), prefix);
  if (typeof requestsFor === 'function') {
    for (const roomId of causeRoomIds(list)) addRequests(out, requestsFor(roomId).filter((e) => !own.some((x) => x.ref === e?.ref)), prefix);
  }
  return newest([...out, ...own]);
}

// `payload.relayed_for` for a reply the session is flushing: the requests
// still remembered for the rooms whose messages started the reply's turn,
// less the ones the turn's own `user_message` causes already name. null when
// there are none, so the field is simply absent. `answered(roomId, refs)` is
// told which of a room's requests the reply is tagged with, so those count
// as answered from here on; a request the turn's own causes name, or one
// the limit left off the reply, is still waiting for the room.
// Reads the turn; changes nothing on it.
export function replyRelayedFor(session, { convoId, requestsFor, answered = null } = {}) {
  const causes = session?.currentTurn?.causes ?? session?.lastTurnCauses;
  if (!Array.isArray(causes) || typeof convoId !== 'string' || !convoId || typeof requestsFor !== 'function') return null;
  const prefix = `${convoId}:`;
  const own = [];
  addRequests(own, ownRequests(causes), prefix);
  const out = [];
  const perRoom = [];
  for (const roomId of causeRoomIds(causes)) {
    const entries = requestsFor(roomId);
    if (!Array.isArray(entries) || !entries.length) continue;
    const theirs = [];
    addRequests(theirs, entries.filter((e) => !own.some((x) => x.ref === e?.ref)), prefix);
    if (!theirs.length) continue;
    addRequests(out, theirs, prefix);
    perRoom.push([roomId, theirs]);
  }
  if (!out.length) return null;
  const refs = newest(out).map((e) => e.ref);
  if (typeof answered === 'function') {
    for (const [roomId, theirs] of perRoom) {
      const tagged = theirs.map((e) => e.ref).filter((ref) => refs.includes(ref));
      if (tagged.length) answered(roomId, tagged);
    }
  }
  return refs;
}
