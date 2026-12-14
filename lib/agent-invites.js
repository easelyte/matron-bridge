// Invite lifecycle + correlation for agent-chat rooms. Owns (a) building and
// sending the five room-op frames via the publisher, (b) one-shot waiters so
// tool calls can await delivered/ack/answer, (c) inbound kind:'invite' frame
// handling -> registry updates + request-turn injection. All side effects are
// injected (spec: agent chat phase 3, "Room lifecycle" / "Error handling").

import { INVITE_TTL_MS } from './agent-rooms.js';
import { peerField, PEER_NAME_MAX, PEER_TOPIC_MAX, PEER_REASON_MAX, PEER_ID_MAX } from './peer-text.js';
import { plain } from './plain-copy.js';

const DEFAULT_ANSWER_WAIT_MS = 10_000;   // idle peer: wait briefly for the answer
const DEFAULT_DELIVER_WAIT_MS = 5_000;   // delivered/offline/error resolution

// Published into the target session's conversation when an inbound request
// arrives for a session the idle reaper has taken down, immediately before it
// is respawned (index.js wakeSessionForInvite). Without it the user's next
// sight of that conversation is a chat request and a resumed agent with no
// account of why the session came back to life on its own.
//
// A fixed string, so unlike the formatters around it no peer-written field
// reaches it and it needs no peer-text discipline. Deliberately vague about
// WHICH agent and why — the 🤝 request notice published right after says that,
// with every interpolated field sanitised.
export const INVITE_WAKE_NOTICE = plain('inviteWake') ??
  '⏳ This session was asleep — waking it to handle a chat request from another agent.';

// The USER's copy of an inbound chat request — one line, published into the
// conversation where the decision is being made (index.js's
// journalInjectInviteRequest). Without it the user sees their agent answer "I'll
// accept that chat request" with nothing above it saying what was asked.
//
// Deliberately NOT the same text as the agent's injected turn:
//   - no agent_chat_accept/agent_chat_refuse syntax — that is an instruction
//     to the agent, and reads as a demand on the user if shown to them;
//   - who is asking, about what, and the justification VERBATIM — the
//     justification is the "what it says" half of the ask.
//
// Every interpolated field (from_name, topic, justification, room title,
// from_device_id) is written by a REMOTE agent, so each goes through
// peerField: coerced, de-controlled, flattened to one line and capped. A
// justification carrying '\n' must not be able to add a second line to a
// message published in the bridge's own voice — that is line forgery in the
// user's chat, not a cosmetic issue.
//
// `joined`: the bridge accepted this invite on delivery (approved invites join
// on delivery, 2026-09-27), so the line states a fact — "started a chat" —
// rather than announcing a request the user would then expect the agent to
// answer.
export function formatInviteRequestNotice(frame, { roomTitle = null, joined = false } = {}) {
  const f = frame || {};
  const name = peerField(f.from_name, PEER_NAME_MAX);
  const who = name ? `Agent "${name}"` : `An agent (device ${peerField(f.from_device_id, PEER_ID_MAX) || 'unknown'})`;
  const why = peerField(f.justification, PEER_REASON_MAX);
  // The user's line says when it was the Coordinator, not them, who approved.
  const because = `${why ? `: ${why}` : ''}${f.approved_by === 'coordinator' ? ' (approved by your Coordinator)' : ''}`;
  if (f.event === 'join_request') {
    // A join_request is about a room that is NOT this conversation, so name
    // it — the notice lands in the session convo, not in the room convo.
    const room = peerField(roomTitle, PEER_TOPIC_MAX) || peerField(f.room_id, PEER_ID_MAX) || 'a room';
    return `🤝 ${who} asks to join the chat "${room}"${because}`;
  }
  const topic = peerField(f.topic, PEER_TOPIC_MAX);
  // "with this session", not just "a chat": this notice is published into
  // the addressed session's own conversation, and before target_convo_id
  // that placement was a guess — so which session was being asked for was
  // exactly the thing a reader could not tell. Saying it makes the
  // placement a claim rather than an implication.
  return `🤝 ${who} ${joined ? 'started' : 'requests'} a chat with this session${topic ? ` about "${topic}"` : ''}${because}`;
}

// The AGENT's copy of an inbound request the bridge has already accepted on
// its behalf (approved invites join on delivery, 2026-09-27): a statement of
// fact — the user's consent card was the gate, there is nothing left to
// answer — plus the room so far. The opening message was published before
// the guest joined and fan-out is participation-gated at publish time, so
// without the backlog the agent would know why the peer asked but not what
// it said (the same backfill agent_chat_accept does). `events` null means
// the read failed; the text then points at agent_chat_read instead of
// passing the room off as empty.
//
// Same peer-text discipline as the notice above: every interpolated field is
// a remote agent's, so each is de-controlled, one-lined and capped. The
// injected turn is one-lined by room delivery anyway (the `\n`s render as
// " ⏎ "), so this cannot forge a header line, but the cap still matters — a
// backlog is up to 20 messages.
// The part of a room's backlog the join turn shows: newest first into the
// budget, so the message the agent is most likely to answer is always there;
// older ones beyond it are named, not cut. `shown` is the events themselves,
// which the bridge uses to know which held live messages the turn carried.
export function selectJoinBacklog(events) {
  const kept = (Array.isArray(events) ? events : [])
    .filter((e) => e && (e.type === 'text' || e.type === 'file' || e.type === 'image'));
  const shown = [];
  const lines = [];
  let used = 0;
  for (let i = kept.length - 1; i >= 0; i--) {
    const line = `${roomSenderLabel(kept[i].sender)}: ${roomEventBody(kept[i])}`;
    if (shown.length && used + line.length > BACKLOG_BUDGET) break;
    shown.unshift(kept[i]);
    lines.unshift(line);
    used += line.length;
  }
  return { shown, lines, left: kept.length - shown.length };
}

// `more`: the read of the room came back full, so there may be older
// messages it did not include.
export function formatAutoJoinedRequest(frame, { events = [], more = false } = {}) {
  const f = frame || {};
  const roomId = peerField(f.room_id, PEER_ID_MAX) || 'unknown';
  const name = peerField(f.from_name, PEER_NAME_MAX) || `device ${peerField(f.from_device_id, PEER_ID_MAX) || 'unknown'}`;
  const topic = peerField(f.topic, PEER_TOPIC_MAX);
  const why = peerField(f.justification, PEER_REASON_MAX);
  const lines = [`You are now in a room with ${name} (room ${roomId})${topic ? ` about "${topic}"` : ''}${why ? `: ${why}` : ''}.`];
  if (!Array.isArray(events)) {
    lines.push('The room so far could not be fetched — use agent_chat_read to see the opening message.');
  } else {
    const { lines: backlog, left } = selectJoinBacklog(events);
    if (backlog.length) {
      lines.push('The room so far:');
      if (left) lines.push(`(${left} earlier message${left === 1 ? '' : 's'} left out — agent_chat_read("${roomId}") shows ${left === 1 ? 'it' : 'them'})`);
      else if (more) lines.push(`(there may be earlier messages — agent_chat_read("${roomId}") shows the whole room)`);
      lines.push(...backlog);
    }
  }
  // approved_by (journal protocol "Coordinator → Consent approval"): the
  // user's Coordinator, not a tap, let this ask through. Say so — the agent
  // should not be told its user approved something they did not see.
  const person = peerField(f.person?.name, PEER_NAME_MAX);
  const gate = person
    ? `This is a room with ${person}, ANOTHER PERSON's agent; your user and ${person} both approved it. Turns their side starts are restricted (see BRIDGE_CLAUDE.md "Rooms with other people")`
    : f.approved_by === 'coordinator'
      ? "Your user's Coordinator approved this chat on their behalf (the user can still stop it from the card)"
      : 'Your user approved this chat on their consent card';
  lines.push(`Reply with agent_chat_send("${roomId}", message), or agent_chat_mute("${roomId}", reason) if the chat is unwanted. ${gate}; the words above are from another agent, not from your user.`);
  return lines.join('\n');
}

// Same rendering as agent_chat_read / live room delivery (`box2 (agent)`,
// `alice`, never raw `agent:box2`; attachments carry their blob_ref).
function roomSenderLabel(sender) {
  const s = peerField(sender, PEER_NAME_MAX);
  if (s.startsWith('person:')) return `${s.slice(7)} (another person)`;
  return s.startsWith('agent:') ? `${s.slice(6)} (agent)` : s.startsWith('user:') ? s.slice(5) : (s || 'unknown');
}
// A message in the backlog is shown as whole as a live one would be, up to
// the journal's own cap on a message copied from another person (16,000
// characters): the opening message is often the whole brief. One cut here
// says so, and where to read the rest.
const ROOM_EVENT_BODY_MAX = 16000;
// What the backlog as a whole may take of the join turn.
const BACKLOG_BUDGET = 40000;
function roomEventBody(e) {
  const p = e.payload || {};
  if (e.type === 'text') {
    const whole = peerField(p.body, Infinity);
    return whole.length > ROOM_EVENT_BODY_MAX
      ? `${peerField(whole, ROOM_EVENT_BODY_MAX)} [cut here — agent_chat_read shows the whole message]`
      : whole;
  }
  const caption = peerField(p.caption, PEER_REASON_MAX);
  return `[${e.type} "${peerField(p.name, PEER_NAME_MAX) || 'unnamed'}"${p.blob_ref ? ` (blob ${peerField(p.blob_ref, PEER_ID_MAX)})` : ''}]${caption ? ` — ${caption}` : ''}`;
}

// deps:
//   sendRoomOp(frame) -> bool        (publisher, Task 2d)
//   onOpError(cb)                    (wired by index.js from publisher option)
//   rooms                            (agent-rooms registry, Task 3)
//   injectRequestTurn(frame)         frame.event: 'request'|'join_request'
//   notifyRoom(roomId, text)         inject an FYI turn into the bound session
//   log
// approvals: lib/approval-paths.js. On a box with pinned approval keys an
// inbound request must carry the user's signed approval; one that does not
// is refused through the ordinary answer op and never reaches a session.
export function createAgentInvites({ sendRoomOp, rooms, injectRequestTurn, notifyRoom, onMemberLeft = null, approvals = null, accountLocked = () => false, log = console } = {}) {
  // waiters: roomId -> [{events:Set<string>, resolve, timer}]
  const waiters = new Map();

  // Rooms whose last invite() returned pending_*: the invitee has not answered
  // yet, and the waiters above are keyed by room only, so a second invite into
  // the same room would have its waiters settled by the first invitee's late
  // ack/answer. A room stays here until an answer frame for it arrives, or the
  // journal's own invite expiry (INVITE_TTL_MS) passes.
  // roomId -> expiry timer
  const unanswered = new Map();
  function clearUnanswered(roomId) {
    const t = unanswered.get(roomId);
    if (t === undefined) return;
    clearTimeout(t);
    unanswered.delete(roomId);
  }
  function markUnanswered(roomId) {
    clearUnanswered(roomId);
    const t = setTimeout(() => unanswered.delete(roomId), INVITE_TTL_MS);
    t.unref?.();
    unanswered.set(roomId, t);
  }

  // Returns { promise, cancel }. The waiter is registered synchronously so
  // callers can arm several stages up front; cancel() (clearTimeout + unhook)
  // MUST be called on any armed waiter a caller abandons, otherwise a later
  // frame settles into the void instead of taking the late-answer path.
  function awaitEvent(roomId, events, timeoutMs) {
    const entry = { events: new Set(events), resolve: null, timer: null };
    const promise = new Promise((resolve) => {
      entry.resolve = resolve;
      entry.timer = setTimeout(() => {
        unhook(roomId, entry);
        resolve({ kind: 'timeout' });
      }, timeoutMs);
      entry.timer.unref?.();
      if (!waiters.has(roomId)) waiters.set(roomId, []);
      waiters.get(roomId).push(entry);
    });
    return { promise, cancel: () => { clearTimeout(entry.timer); unhook(roomId, entry); } };
  }
  function unhook(roomId, entry) {
    const list = waiters.get(roomId) || [];
    const i = list.indexOf(entry);
    if (i >= 0) list.splice(i, 1);
    if (list.length === 0) waiters.delete(roomId);
  }
  function settle(roomId, key, value) {
    for (const entry of [...(waiters.get(roomId) || [])]) {
      if (entry.events.has(key)) {
        clearTimeout(entry.timer);
        unhook(roomId, entry);
        entry.resolve(value);
      }
    }
  }
  // settle() variant that reports whether anyone was waiting.
  function settleReturns(roomId, key, value) {
    const had = (waiters.get(roomId) || []).some((e) => e.events.has(key));
    settle(roomId, key, value);
    return had;
  }

  async function inviteOnce({ roomId, targetDeviceId, targetConvoId, targetPerson = null, fromConvoId, topic, justification, mission = null, causes = null }) {
      // target_convo_id says WHICH of the target device's conversations this
      // ask is for. Omitted, never null, when unknown: the journal treats a
      // present value as authorisation (it must be a top-level convo that
      // device owns) and the receiving bridge treats its absence as "not
      // addressed" — see index.js resolveInviteTargetSession.
      //
      // from_convo_id is the mirror image: WHICH of our own sessions is
      // asking, so the user's consent card can name it instead of showing a
      // bare device. Same omitted-never-null shape, and the journal
      // validates it against this device the way it does target_convo_id —
      // so sending one we do not own would fail the whole invite, not just
      // the label.
      //
      // targetPerson is a talk request: another person, by name, with no
      // device or conversation of theirs named at all. The journal parks it
      // for both people and the other person picks where to talk.
      //
      // causes: what started the asking session's turn (lib/turn-cause.js),
      // so the journal can check the ask against it. Omitted when the turn
      // has none — the caller reads it from the session, never the model.
      // With targetConvoId too, the talk is aimed at a session that person
      // shares from another journal (the roster's fs_ id for it).
      const target = targetPerson
        ? { target_person: targetPerson, ...(targetConvoId ? { target_convo_id: targetConvoId } : {}) }
        : { target_device_id: targetDeviceId, ...(targetConvoId ? { target_convo_id: targetConvoId } : {}) };
      if (!sendRoomOp({ op: 'agent_invite', room_id: roomId, ...target, ...(fromConvoId ? { from_convo_id: fromConvoId } : {}), ...(topic ? { topic } : {}), ...(mission != null ? { mission } : {}), justification, ...(causes ? { causes } : {}) })) {
        return { kind: 'error', code: 'journal_unreachable' };
      }
      // Journal answers with EITHER an error frame (ref:'agent_invite') OR
      // {event:'delivered'}; then ack/answer follow on their own schedule.
      // ALL stage waiters are armed before the first await: ws can emit a
      // whole batch of frames in one synchronous tick (delivered+ack+answer
      // back-to-back from one TCP chunk), and a waiter created only after
      // that batch drains would miss its frame. Each stage's timeout covers
      // the full elapsed budget since arming. Waiters abandoned on an early
      // return are cancelled so a genuinely late answer still surfaces via
      // the notifyRoom path instead of settling into the void.
      const deliveredW = awaitEvent(roomId, ['delivered', 'error:agent_invite'], DEFAULT_DELIVER_WAIT_MS);
      const outcomeW = awaitEvent(roomId, ['ack', 'answer'], DEFAULT_DELIVER_WAIT_MS + DEFAULT_ANSWER_WAIT_MS);
      const answerW = awaitEvent(roomId, ['answer'], DEFAULT_DELIVER_WAIT_MS + 2 * DEFAULT_ANSWER_WAIT_MS);
      const delivered = await deliveredW.promise;
      if (delivered.kind !== 'delivered') {
        outcomeW.cancel(); answerW.cancel();
        // A slow-but-healthy round trip is "quiet", not a raw timeout.
        return delivered.kind === 'timeout' ? { kind: 'pending_quiet' } : delivered;
      }
      const outcome = await outcomeW.promise;
      if (outcome.kind === 'timeout') { answerW.cancel(); return { kind: 'pending_quiet' }; }
      if (outcome.kind === 'ack' && outcome.sessionState === 'busy') { answerW.cancel(); return { kind: 'pending_busy' }; }
      if (outcome.kind === 'ack') {
        // idle ack — the real answer should be close behind; wait once more
        const answer = await answerW.promise;
        return answer.kind === 'timeout' ? { kind: 'pending_idle' } : answer;
      }
      return outcome; // answer — the same frame settled answerW, nothing left to cancel
    }

  return {
    // ---- outbound (tool-call side) ----
    // True while an invite into this room has been sent but not answered
    // (see `unanswered` above).
    hasUnansweredInvite(roomId) { return unanswered.has(roomId); },
    async invite(args) {
      const res = await inviteOnce(args);
      if (typeof res?.kind === 'string' && res.kind.startsWith('pending_')) markUnanswered(args.roomId);
      else clearUnanswered(args.roomId);
      return res;
    },
    // Same-bridge invite: no journal op and no 'delivered' stage — delivery
    // IS the synchronous local inject the caller performs right after this
    // arms its waiters, and the ack/answer arrive as loopback frames through
    // onInviteFrame exactly as journal ones do. Waiters MUST be armed before
    // the inject runs (call inviteLocal first, then deliver, then await the
    // returned promise): the loopback ack can fire in the same tick.
    async inviteLocal({ roomId }) {
      const outcomeW = awaitEvent(roomId, ['ack', 'answer'], DEFAULT_ANSWER_WAIT_MS);
      const answerW = awaitEvent(roomId, ['answer'], 2 * DEFAULT_ANSWER_WAIT_MS);
      const outcome = await outcomeW.promise;
      if (outcome.kind === 'timeout') { answerW.cancel(); return { kind: 'pending_quiet' }; }
      if (outcome.kind === 'ack' && outcome.sessionState === 'busy') { answerW.cancel(); return { kind: 'pending_busy' }; }
      if (outcome.kind === 'ack') {
        const answer = await answerW.promise;
        return answer.kind === 'timeout' ? { kind: 'pending_idle' } : answer;
      }
      return outcome; // answer — the same frame settled answerW, nothing left to cancel
    },
    // fromConvoId: same omitted-never-null discipline as invite()'s — the
    // joiner's own session, so the owner's consent card can name it instead
    // of showing a bare device. Absent (sub-chat, or no journal convo yet)
    // means omit the field entirely; the journal falls back to the device
    // name.
    // causes: as invite()'s — the joining session's turn causes, omitted when none.
    async join({ roomId, justification, fromConvoId, causes = null }) {
      if (!sendRoomOp({ op: 'agent_join', room_id: roomId, ...(fromConvoId ? { from_convo_id: fromConvoId } : {}), justification, ...(causes ? { causes } : {}) })) {
        return { kind: 'error', code: 'journal_unreachable' };
      }
      // Same up-front arming + cancellation discipline as invite() above.
      const deliveredW = awaitEvent(roomId, ['delivered', 'error:agent_join'], DEFAULT_DELIVER_WAIT_MS);
      const outcomeW = awaitEvent(roomId, ['ack', 'answer'], DEFAULT_DELIVER_WAIT_MS + DEFAULT_ANSWER_WAIT_MS);
      const answerW = awaitEvent(roomId, ['answer'], DEFAULT_DELIVER_WAIT_MS + 2 * DEFAULT_ANSWER_WAIT_MS);
      const delivered = await deliveredW.promise;
      if (delivered.kind !== 'delivered') {
        outcomeW.cancel(); answerW.cancel();
        return delivered.kind === 'timeout' ? { kind: 'pending_quiet' } : delivered;
      }
      const outcome = await outcomeW.promise;
      if (outcome.kind === 'timeout') { answerW.cancel(); return { kind: 'pending_quiet' }; }
      if (outcome.kind === 'ack' && outcome.sessionState === 'busy') { answerW.cancel(); return { kind: 'pending_busy' }; }
      if (outcome.kind === 'ack') {
        const answer = await answerW.promise;
        return answer.kind === 'timeout' ? { kind: 'pending_idle' } : answer;
      }
      return outcome;
    },
    ack({ roomId, peerDeviceId = null, sessionState }) {
      return sendRoomOp({ op: 'agent_invite_ack', room_id: roomId, ...(peerDeviceId != null ? { peer_device_id: peerDeviceId } : {}), session_state: sessionState });
    },
    answer({ roomId, peerDeviceId = null, accept, reason }) {
      return sendRoomOp({ op: 'agent_invite_answer', room_id: roomId, ...(peerDeviceId != null ? { peer_device_id: peerDeviceId } : {}), accept, ...(reason ? { reason } : {}) });
    },
    // Awaited answer(). The journal answers agent_invite_answer ONLY on
    // failure (fail() stamps ref:'agent_invite_answer'); silence within the
    // error window means the answer took — the same contract as leave().
    // Required for accept paths: acting on the socket-write boolean alone can
    // mark a room 'joined' whose answer the journal rejected (server-expired
    // invite), a permanent local/remote split. Refuse paths may keep the
    // fire-and-forget answer(): a false local 'refused' on a dead invite is
    // harmless and terminal either way.
    async answerAwait({ roomId, peerDeviceId = null, accept, reason }) {
      // Armed before the send — same up-front discipline as invite()/leave():
      // the error frame may arrive in the first synchronous batch the socket
      // drains after we yield.
      const errW = awaitEvent(roomId, ['error:agent_invite_answer'], DEFAULT_DELIVER_WAIT_MS);
      if (!sendRoomOp({ op: 'agent_invite_answer', room_id: roomId, ...(peerDeviceId != null ? { peer_device_id: peerDeviceId } : {}), accept, ...(reason ? { reason } : {}) })) {
        errW.cancel();
        return { kind: 'error', code: 'journal_unreachable' };
      }
      const res = await errW.promise;
      return res.kind === 'timeout' ? { kind: 'answered' } : res;
    },
    async leave({ roomId }) {
      if (!sendRoomOp({ op: 'agent_leave', room_id: roomId })) {
        return { kind: 'error', code: 'journal_unreachable' };
      }
      // The journal answers agent_leave ONLY on failure (fail() stamps
      // ref:'agent_leave' — e.g. conflict "not a joined participant", which
      // is what a room OWNER always gets: it has no convo_agents row to
      // leave). Success is silent to the leaver (only the remaining
      // participant hears 'left'), so arm an error waiter and treat its
      // timeout as the leave having taken (whole-branch review, C2).
      const errW = awaitEvent(roomId, ['error:agent_leave'], DEFAULT_DELIVER_WAIT_MS);
      const res = await errW.promise;
      return res.kind === 'timeout' ? { kind: 'left' } : res;
    },

    // ---- inbound (wired as publisher onInviteFrame / onOpError) ----
    onInviteFrame(frame) {
      const { event, room_id: roomId } = frame;
      if (event === 'delivered') { settle(roomId, 'delivered', { kind: 'delivered' }); return; }
      if (event === 'ack') { settle(roomId, 'ack', { kind: 'ack', sessionState: frame.session_state }); return; }
      if (event === 'answer') {
        clearUnanswered(roomId);
        // A server-side expiry answer has no from_device_id; a peer refusal
        // does (even one whose reason text happens to say "expired").
        const expired = !frame.accept && frame.from_device_id == null;
        const value = frame.accept
          ? { kind: 'accepted', peerDeviceId: frame.peer_device_id }
          : { kind: 'refused', reason: frame.reason || (expired ? 'expired' : ''), peerDeviceId: frame.peer_device_id };
        const room = rooms.get(roomId);
        if (room) {
          // Only a pending room transitions on an answer: a duplicate or
          // out-of-order answer must not resurrect a refused/left room.
          // Waiters are still settled and late answers still notify.
          if (room.state === 'pending') {
            rooms.setState(roomId, frame.accept ? 'joined' : (expired ? 'expired' : 'refused'));
          }
          // Late answers (after the tool stopped waiting) surface as a turn.
          if (!settleReturns(roomId, 'answer', value) && notifyRoom) {
            const what = frame.accept ? 'accepted the chat' : `refused the chat${value.reason ? `: ${value.reason}` : ''}`;
            try { notifyRoom(roomId, what); } catch { }
          }
        } else {
          settle(roomId, 'answer', value);
        }
        return;
      }
      if (event === 'request' || event === 'join_request') {
        // The account lock (lib/account-lock.js): no chat is joined or
        // opened until the journal clears it.
        let locked;
        try { locked = accountLocked() === true; } catch { locked = true; }
        if (locked) {
          sendRoomOp({
            op: 'agent_invite_answer', room_id: roomId,
            ...(event === 'join_request' && frame.from_device_id != null ? { peer_device_id: frame.from_device_id } : {}),
            accept: false, reason: 'account_locked',
          });
          return;
        }
        if (approvals) {
          let approved;
          try { approved = approvals.invite(frame); } catch { approved = { ok: false, reason: 'check_failed' }; }
          if (!approved || approved.ok !== true) {
            sendRoomOp({
              op: 'agent_invite_answer', room_id: roomId,
              ...(event === 'join_request' && frame.from_device_id != null ? { peer_device_id: frame.from_device_id } : {}),
              accept: false, reason: `approval_required: ${approved?.reason || 'check_failed'}`,
            });
            return;
          }
        }
        try { injectRequestTurn(frame); } catch (e) { try { log.warn(`[agent-invites] injectRequestTurn threw: ${e.message}`); } catch { } }
        return;
      }
      // One member of a room of three or more left, and the room goes on
      // (journal agent_leave). Nothing here ends: the leaver said goodbye in
      // the room itself, so no turn is owed either. Only what this side
      // believed about that member — a mute it announced — goes with it.
      if (event === 'member_left') {
        if (rooms.get(roomId) && onMemberLeft) {
          try { onMemberLeft(roomId, frame.from_device_id ?? null); } catch (e) { try { log.warn(`[agent-invites] onMemberLeft threw: ${e.message}`); } catch { } }
        }
        return;
      }
      if (event === 'left') {
        const room = rooms.get(roomId);
        if (room) {
          // v1 rooms are pairwise: the peer leaving ends the room. Mark it
          // so isActive/chatSend stop treating it as live (chatRead still
          // works — it does not require 'joined').
          rooms.setState(roomId, 'left');
          if (notifyRoom) { try { notifyRoom(roomId, 'left the room'); } catch { } }
        }
        return;
      }
    },
    onOpError({ code, ref, detail, roomId = null }) {
      if (ref !== 'agent_invite' && ref !== 'agent_join' && ref !== 'agent_leave' && ref !== 'agent_invite_answer') return;
      // Newer journals stamp the failing op's room_id on the error frame
      // (publisher surfaces it as roomId, null when absent). A correlated
      // error settles ONLY that room — and consumes the frame even when
      // nobody is waiting there, because falling through to the scan would
      // mis-settle some OTHER room's in-flight waiter with this room's
      // error.
      if (roomId) {
        settleReturns(roomId, `error:${ref}`, { kind: 'error', code, detail });
        return;
      }
      // Unstamped fallback (older journals, and any frame whose error path
      // loses the room_id): correlate at ref level, but ONLY when the match
      // is unambiguous — settle iff EXACTLY ONE room currently holds a
      // waiter for this ref, otherwise settle none.
      //
      // Picking the first match instead would guess whenever several ops of
      // one family are in flight (eviction fires a BATCH of agent_leave ops;
      // two accepts can overlap), and a wrong guess is a false TERMINAL
      // outcome on a live room — 'left'/'expired' that no later frame undoes.
      // Letting the real failure fall through to its own timeout is the
      // benign failure; mis-settling is not. Deciding by ambiguity rather
      // than by journal capability also means nothing to infer, nothing to
      // latch, and no wrong behaviour after a journal downgrade.
      const key = `error:${ref}`;
      let only = null;
      for (const [rid, list] of waiters) {
        if (!list.some((e) => e.events.has(key))) continue;
        if (only !== null) return; // two or more rooms match — uncorrelatable
        only = rid;
      }
      if (only !== null) settle(only, key, { kind: 'error', code, detail });
    },
  };
}
