// Coordinator session control, calling side (spec
// docs/superpowers/specs/2026-09-29-coordinator-session-control-design.md,
// "Decisions"): the three MCP tools' HTTP handlers. The Coordinator's
// bridge sends the journal a `session_control` op, waits for the `sent`
// ack (or an error frame keyed by request id), answers the tool at once,
// and later turns the `result` frame — which can take minutes when the
// target box has to wake — into a notice in the Coordinator's own chat.
// Same waiter/settle shape as lib/agent-spawn.js.
import { randomUUID } from 'crypto';
import { describeControlResult } from './session-control.js';
import { causesForAsk } from './turn-cause.js';

const ACTIONS = { setModel: 'set_model', compact: 'compact', carryOn: 'carry_on' };
const RESULT_TTL_MS = 10 * 60 * 1000;

// What the Coordinator is told when a carry-on is refused for a user-only
// box (coordinator/procedures/30-unstick-a-session.md says the same). The
// journal refuses unless the turn was started by the user's own message, or
// their reply or tap on an item this conversation owns, at most ten minutes
// ago, and by nothing else. The bridge knows what started the turn, so it
// says which of those failed.
const USER_ONLY_HEAD = 'that session is on a box only the user sends work to, so a carry-on goes there only in a turn the user started, and this turn ';
const USER_ONLY_ASK = 'File a question item that names the session, says why it stopped and quotes the exact message, with one button to send it; '
  + 'when the user taps, send the same carry-on in the turn that tap starts. Do not retry before then.';
export const USER_ONLY_CARRY_ON = `${USER_ONLY_HEAD}was not. ${USER_ONLY_ASK}`;
const USERS_OWN_KINDS = new Set(['user_message', 'item_reply', 'item_tap']);
const CAUSE_WORDS = {
  room_message: 'a room message', routine: 'a routine', reminder: 'a reminder', alert: 'an alert', carry_on: 'a carry-on',
  spawn_outcome: 'a spawn outcome', handoff: 'a handoff', integration: 'an integration\'s button',
};
export function userOnlyCarryOnRefusal(causes) {
  const list = Array.isArray(causes) ? causes : [];
  const own = list.filter((c) => USERS_OWN_KINDS.has(c?.kind));
  const rest = list.filter((c) => !USERS_OWN_KINDS.has(c?.kind));
  if (!own.length) return USER_ONLY_CARRY_ON;
  // Only a reply or tap on an item leaves a button to offer again; a typed
  // message has none, so that case keeps the ask to file a question item.
  const again = own.some((c) => c.kind !== 'user_message')
    ? 'Put the same button on the same item again (item_comment with actions) and send the same carry-on in the turn that tap starts.'
    : USER_ONLY_ASK;
  if (rest.length) {
    // The user's reply reached a turn something else had started.
    const what = [...new Set(rest.map((c) => CAUSE_WORDS[c.kind] || 'something else'))].join(' and ');
    return `${USER_ONLY_HEAD}was started by ${what} as well as the user's reply, so it does not count as theirs. `
      + `Do not retry in this turn, and do not tell the user their tap started it. ${again}`;
  }
  return `${USER_ONLY_HEAD}does not count: the user's message or tap must be at most ten minutes old, `
    + `and a reply or tap must be on an item this conversation owns, on a button no integration wrote. ${again}`;
}

export function createSessionControlHandlers({
  sessions,
  publisher,
  journalConvoIdFor = () => null,
  zoneFor = () => null,
  // (session, convoId) -> boolean. index.js passes the consent tools' test:
  // the spawn-time flag, or the journal's current role holder, so a
  // Coordinator that spawned before the role was known is not refused.
  isCoordinator = (session) => session?.coordinator === true,
  // (convoId, text) -> void: the Coordinator-chat notice for a result.
  notify = () => {},
  // (data) -> {status, body}: the compact_self path (lib/self-compact.js),
  // which a session_compact aimed at the caller's own conversation runs
  // instead of being refused.
  compactSelf = null,
  pendingTimeoutMs = 10000,
  resultTtlMs = RESULT_TTL_MS,
  log = console,
} = {}) {
  const waiters = new Map();   // request_id -> {resolve, timer}
  const inflight = new Map();  // request_id -> {convoId, action, targetConvoId, ts}

  const await_ = (rid, timeoutMs) => new Promise((resolve) => {
    const timer = setTimeout(() => { waiters.delete(rid); resolve({ kind: 'timeout' }); }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    waiters.set(rid, { resolve, timer });
  });
  const settle = (rid, value) => {
    const w = waiters.get(rid);
    if (!w) return false;
    clearTimeout(w.timer);
    waiters.delete(rid);
    w.resolve(value);
    return true;
  };
  // An outcome that never came is still an outcome the Coordinator is owed.
  function sweep() {
    const now = Date.now();
    for (const [rid, ctx] of inflight) {
      if (now - ctx.ts <= resultTtlMs) continue;
      inflight.delete(rid);
      try { notify(ctx.convoId, describeControlResult({ ok: false, error: { code: 'no_outcome', detail: `no result from the target bridge within ${Math.round(resultTtlMs / 60000)} min` } }, { action: ctx.action }), { failed: true }); } catch { /* best effort */ }
    }
  }

  function caller(data) {
    const roomId = data?.roomId;
    if (!roomId) return { err: { status: 400, body: { error: 'roomId is required' } } };
    const session = sessions.get(roomId);
    if (!session) return { err: { status: 404, body: { error: 'no session for this room' } } };
    const convoId = journalConvoIdFor(session);
    // The journal refuses a non-Coordinator too; this is the clearer message.
    if (isCoordinator(session, convoId) !== true) {
      return { err: { status: 403, body: { error: 'only the Coordinator may control other sessions — this conversation is not the Coordinator' } } };
    }
    if (!convoId) return { err: { status: 409, body: { error: 'this session has no journal conversation yet' } } };
    return { session, convoId };
  }

  async function send(data, action, fields) {
    const { session, convoId, err } = caller(data);
    if (err) return err;
    const target = data?.target_convo_id;
    if (typeof target !== 'string' || !target) return { status: 400, body: { error: 'target_convo_id is required — the target conversation id from agent_roster or mission_get' } };
    if (target === convoId) {
      if (action === ACTIONS.compact && compactSelf) return compactSelf({ roomId: data.roomId, ...(typeof data?.reason === 'string' ? { reason: data.reason.slice(0, 200) } : {}) });
      return { status: 400, body: { error: 'that is this conversation — session control targets other sessions' } };
    }
    const reason = typeof data?.reason === 'string' && data.reason.trim() ? data.reason.trim().slice(0, 200) : null;
    const rid = randomUUID();
    // A carry-on carries the causes of the Coordinator's turn that sent it,
    // read from the session the bridge drives (never the request body): the
    // journal keeps them on its record of the carry-on, so an ask the target
    // makes in the turn it starts is held to the Coordinator's own-ask rule.
    const causes = action === ACTIONS.carryOn ? causesForAsk(session) : null;
    const frame = {
      op: 'session_control', request_id: rid, from_convo_id: convoId, target_convo_id: target, action,
      ...fields, ...(reason ? { reason } : {}), ...(causes ? { causes } : {}),
    };
    const p = await_(rid, pendingTimeoutMs);
    sweep();
    inflight.set(rid, { convoId, roomId: data.roomId, action, targetConvoId: target, ts: Date.now() });
    if (!publisher.sendRoomOp(frame)) {
      settle(rid, { kind: 'discarded' });
      inflight.delete(rid);
      return { status: 502, body: { error: 'journal unreachable' } };
    }
    const r = await p;
    if (r.kind === 'timeout') { inflight.delete(rid); return { status: 504, body: { error: 'timed out waiting for the journal' } }; }
    if (r.kind === 'op_error') {
      inflight.delete(rid);
      if (r.code === 'forbidden' && r.detail === 'not_coordinator') return { status: 403, body: { error: 'the journal does not list this conversation as the Coordinator' } };
      if (r.code === 'not_found') return { status: 404, body: { error: 'no such session — the conversation id is wrong, belongs to another user, or its box is hidden by privacy' } };
      if (r.code === 'agent_unreachable') return { status: 502, body: { error: 'the target box is offline and cannot be woken from here' } };
      // A box that takes new work only on the user's own say: a carry-on goes
      // there only in a turn the user's message or tap started.
      if (r.code === 'forbidden' && r.detail === 'user_only') return { status: 403, body: { error: userOnlyCarryOnRefusal(causes) } };
      if (r.code === 'bad_request') return { status: 400, body: { error: r.detail || 'bad request' } };
      return { status: 502, body: { error: `journal refused: ${r.code}${r.detail ? ` — ${r.detail}` : ''}` } };
    }
    if (r.kind === 'sent') {
      return { status: 200, body: { sent: true, request_id: rid, ...(r.targetWaking ? { target_waking: true } : {}) } };
    }
    inflight.delete(rid);
    return { status: 502, body: { error: 'journal returned a malformed ack' } };
  }

  return {
    setModel(data) {
      const model = typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : null;
      const agent = typeof data?.agent === 'string' && data.agent ? data.agent : null;
      const effort = typeof data?.effort === 'string' && data.effort.trim() ? data.effort.trim().toLowerCase() : null;
      if (!model && !agent && !effort) return Promise.resolve({ status: 400, body: { error: 'model, agent or effort is required' } });
      return send(data, ACTIONS.setModel, { ...(model ? { model } : {}), ...(agent ? { agent } : {}), ...(effort ? { effort } : {}) });
    },
    compact(data) {
      return send(data, ACTIONS.compact, {});
    },
    carryOn(data) {
      const message = typeof data?.message === 'string' && data.message.trim() ? data.message.trim() : null;
      if (!message) return Promise.resolve({ status: 400, body: { error: 'message is required — what the session should do next' } });
      const when = data?.when === 'after_limit_reset' ? 'after_limit_reset' : 'now';
      return send(data, ACTIONS.carryOn, { message, when });
    },

    onSessionControlFrame(frame) {
      if (!frame || frame.kind !== 'session_control' || typeof frame.request_id !== 'string') return;
      if (frame.event === 'sent') {
        settle(frame.request_id, { kind: 'sent', targetWaking: frame.target_waking === true });
        return;
      }
      if (frame.event === 'result') {
        const ctx = inflight.get(frame.request_id);
        if (!ctx) return; // unknown or already handled (at-most-once on the wire, but be safe)
        inflight.delete(frame.request_id);
        const session = sessions.get(ctx.roomId);
        const zone = session && journalConvoIdFor(session) === ctx.convoId ? zoneFor(session) : null;
        const text = describeControlResult(frame, { action: ctx.action, box: frame.result?.box, zone });
        try { notify(ctx.convoId, text, { failed: frame.ok !== true }); } catch (e) { log.warn?.(`[session-control] notify failed: ${e.message}`); }
      }
    },

    // Error frames from the journal carry the request id; `true` means owned.
    onOpError({ code, ref, detail, requestId } = {}) {
      if (typeof requestId === 'string' && settle(requestId, { kind: 'op_error', code, detail })) return true;
      // An older journal keys the frame by ref alone.
      if (typeof ref === 'string' && settle(ref, { kind: 'op_error', code, detail })) return true;
      return false;
    },

    _inflightCount: () => inflight.size,
  };
}
