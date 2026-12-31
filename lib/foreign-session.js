import { protectOutboundHandlers } from './outbound-redaction.js';
// The stateful half of foreign turns (lib/foreign-turn.js is the pure
// policy): which session is in a turn another person started, the one-shot
// approvals its user granted, the "Allow once" asks waiting on a tap, and the
// person-room context the journal gives each room. Everything I/O-shaped is
// injected so this is testable without a journal or a claude process.
//
// deps:
//   sharing.personRoom(roomId) -> {status, data:{person_room}}
//   sharing.mission(id) -> {status, data:{mission}}   (optional: the grant level)
//   sharing.lookup(user, num) -> {status, data:{kind, id}} (optional: their numbers)
//   items.get(id) / items.create(body) / items.close(id, body) -> {status, data}
//   items.reopen(id, body) / items.update(id, body) -> {status, data}   (optional: an allowed call's error)
//   items.comment(id, body) -> {status, data}   (the review under a notice)
//   journalConvoIdFor(session) -> convo id the session publishes into
//   sendText(session, text) -> bool       (inject a turn, skipJournalMirror)
//   publishNotice(convoId, text)
//   isOccupied(session) -> bool           (busy / prompt open)
//   flag: { set(roomKey), clear(roomKey) } (set throws when it cannot write)
//   store: { load() -> object, save(object) }  (pending asks, survives restarts)
//   reviewStore: { load() -> object, save(object) }  (optional: notices owed a review, survives restarts)
//   trackerBase() -> the user's tracker link prefix, or null (optional: item links in comments)
//   now() -> ms
//   trusted: { actions: Set, notices: Set }  (optional: lib/foreign-turn.js
//     parseTrustedPeople; people whose asks are taken without a card)
import {
  canAnswer, decideForeignCall, foreignRouteAllowed, foreignTurnBanner, allowanceTurnText, actionRequestItem, actionHash, personLabel,
  canonicalJson, foreignAllowedToolNames, bridgeToolName, ACTION_INPUT_MAX, ACTION_PENDING_MAX, allowedCallErrorLine,
  noticeItem, NOTICE_TITLE_MAX, NOTICE_TEXT_MAX, isTrustedTurn,
  reviewTurnFor, reviewTurnText, validateReview, reviewComment, reviewDuplicateComment, duplicateMovedComment, itemMayBeVisibleToOthers, REVIEW_MISSING_COMMENT,
} from './foreign-turn.js';
import { formatItemTurn } from './items-turn.js';
import { BIDI_CONTROLS } from './foreign-action-view.js';
import { plain } from './plain-copy.js';
import { peerField, withoutMentions } from './peer-text.js';
import { PERSON_MAX } from './person-ref.js';
import { DOCS_FOREIGN_ERROR, isDocsTool } from './docs-tools.js';

// The level of a grant as the journal reports it on a mission row: on the
// person-room row's mission (`level`), or on a shared mission (`grant`).
const levelOf = (m) => (typeof m?.level === 'string' ? m.level : (typeof m?.grant?.level === 'string' ? m.grant.level : null));

// An "Allow once" item nobody tapped is forgotten after a week.
export const ACTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// A room's person-room context is re-read at most this often.
const CONTEXT_TTL_MS = 30_000;

// How many notice reviews one session may have waiting for a turn. A turn
// another person started can file notice after notice; past this, a notice
// is filed without a review.
export const REVIEW_PARKED_MAX = 5;

// The one idempotency key for whatever is posted under a notice about its
// review: the review itself, or the comment saying none came.
const reviewKey = (itemId) => `foreign-review-${itemId}`;

export const ALLOW_LABEL = 'Allow once';
export const DECLINE_LABEL = 'Decline';

// gateBlocked(session): why a turn another person started cannot be gated
// for this session right now (the bridge's PreToolUse hook cannot run), or
// null. Such a turn is then not started, a continuation included.
// codexForeign(): whether Codex sessions take such turns at all
// (lib/codex-foreign-gate.js; off by default). When it is off, a Codex
// session never takes one: it has no gate to run them behind.
export function createForeignSessions({ sharing, items, journalConvoIdFor, sendText, publishNotice, isOccupied, flag, store, reviewStore = null, gateBlocked = () => null, codexForeign = () => false, trackerBase = () => null, roomTitle = null, trusted = null, redact, now = Date.now, log = console } = {}) {
  // MATRON_FOREIGN_ACTION_TRUSTED / MATRON_FOREIGN_NOTICE_TRUSTED, parsed.
  const trustedActions = trusted?.actions instanceof Set ? trusted.actions : new Set();
  const trustedNotices = trusted?.notices instanceof Set ? trusted.notices : new Set();
  // A room's title, for the "Allow once" card. Never throws.
  const titleOfRoom = (id) => { try { const t = roomTitle?.(id); return typeof t === 'string' && t.trim() ? t : null; } catch { return null; } };
  // journal room id -> {at, row|null}
  const contexts = new Map();
  // Comment ids already turned into a foreign item turn (replays on
  // reconnect must not start a second one). Bounded.
  const seenComments = new Set();
  // session roomKey -> {allow: Map(hash -> itemId), allowed: {toolUseId, toolName, itemId}|null, parked: [{turn, text, hash?, itemId, review?}], routeOnce: number, filing: number, reviewing: number}
  const perSession = new Map();
  let pending = loadPending();
  // Notices that say a review is coming: notice item id -> {convoId,
  // createdAt, missed}. An entry leaves when its review is stored, or when
  // the journal has taken the comment saying none came. Persisted, so a
  // notice whose review was lost with the process still gets that comment:
  // whatever a previous process left is missed by definition.
  const owed = loadOwed();
  const settling = new Set();

  const state = (key) => {
    if (!perSession.has(key)) perSession.set(key, { allow: new Map(), allowed: null, parked: [], routeOnce: 0, filing: 0, reviewing: 0 });
    return perSession.get(key);
  };

  function loadPending() {
    let raw;
    try { raw = store?.load?.() || {}; } catch { raw = {}; }
    const out = new Map();
    const cutoff = now() - ACTION_TTL_MS;
    for (const [id, v] of Object.entries(raw)) {
      if (v && typeof v === 'object' && v.createdAt > cutoff) out.set(id, v);
    }
    return out;
  }
  function savePending() {
    try { store?.save?.(Object.fromEntries(pending)); } catch (e) { try { log.warn(`[foreign] saving pending asks failed: ${e.message}`); } catch { } }
  }

  // The person-room row for a journal room, as the journal sees it now.
  // Cached briefly; a failed read leaves the turn at its narrowest (room
  // only), never wider.
  async function refreshContext(roomId) {
    try {
      const r = await sharing.personRoom(roomId);
      let row = r?.status === 200 ? (r.data?.person_room ?? null) : null;
      // The guest side's level on the attached mission (phase 3): from the
      // row when the journal says it, else from the mission's own grant.
      if (row?.role === 'guest' && row.mission?.id && !levelOf(row.mission)) {
        const level = await grantLevel(row.mission.id);
        if (level) row = { ...row, mission: { ...row.mission, level } };
      }
      contexts.set(roomId, { at: now(), row });
      return row;
    } catch {
      contexts.set(roomId, { at: now(), row: null });
      return null;
    }
  }
  async function contextFor(roomId) {
    const c = contexts.get(roomId);
    if (c && now() - c.at < CONTEXT_TTL_MS) return c.row;
    return refreshContext(roomId);
  }

  // A mission row as the journal serves it to this user: own, or another
  // person's with `owner` and `grant` set.
  async function readMission(id) {
    if (typeof sharing?.mission !== 'function') return null;
    try {
      const r = await sharing.mission(id);
      return r?.status === 200 ? (r.data?.mission ?? null) : null;
    } catch { return null; }
  }
  async function grantLevel(missionId) {
    const m = await readMission(missionId);
    return m?.owner ? levelOf(m) : null;
  }

  // The turn object the gate decides on. `person` comes from the frame (the
  // journal's own stamp); role and mission from the person-room row.
  // `verified`: every message in the turn carried the journal's own
  // `person:` stamp (not a person inferred from the room). Only such a turn
  // can be matched against a trusted list.
  function turnFor(roomId, person, row, { verified = false } = {}) {
    const mission = row?.mission && Number.isInteger(row.mission.num) ? { id: row.mission.id, num: row.mission.num, owner: row.mission.owner, title: row.mission.title } : null;
    const role = row?.role === 'owner' ? 'owner' : 'guest';
    return { roomId, person, role, mission, ...(mission && role === 'guest' && levelOf(row.mission) === 'contribute' ? { contribute: true } : {}), ...(verified === true ? { verified: true } : {}) };
  }

  // The turn for another person's comment on a tracker item (phase 3): no
  // room, scoped to the item's mission. Own mission -> owner side; another
  // person's (the journal sets `owner` on it) -> guest side, contributing
  // when the grant says so. Anything unreadable -> no mission, the
  // narrowest turn.
  async function itemTurnFor(payload, person, { verified = false } = {}) {
    const base = { roomId: null, person, role: 'guest', mission: null, item: { id: payload.item_id, num: Number.isInteger(payload.num) ? payload.num : null }, ...(verified === true ? { verified: true } : {}) };
    // The journal names the item's mission on the marker (`mission_id`);
    // a marker without it falls back to reading the item.
    let missionId = typeof payload.mission_id === 'string' && payload.mission_id ? payload.mission_id : null;
    if (!missionId) {
      let item;
      try {
        const r = await items.get(payload.item_id);
        item = r?.status === 200 ? (r.data?.item ?? null) : null;
      } catch { item = null; }
      missionId = typeof item?.mission_id === 'string' && item.mission_id ? item.mission_id : null;
    }
    if (!missionId) return base;
    const m = await readMission(missionId);
    if (!m || m.id !== missionId || !Number.isInteger(m.num)) return base;
    const theirs = !!m.owner && typeof m.owner === 'object' && typeof m.owner.name === 'string';
    // On the contributor's side the marker says whose mission it is
    // (`shared_by`); it must agree with the mission as read.
    const sharedBy = payload.shared_by && typeof payload.shared_by === 'object' ? payload.shared_by.name : null;
    if (sharedBy && (!theirs || sharedBy !== m.owner.name)) return base;
    const mission = { id: m.id, num: m.num, owner: theirs ? m.owner.name : null, title: m.title };
    if (!theirs) return { ...base, role: 'owner', mission };
    return { ...base, role: 'guest', mission, ...(levelOf(m) === 'contribute' ? { contribute: true } : {}) };
  }

  function begin(session, turn) {
    try { flag.set(session.roomId); } catch (e) {
      try { log.warn(`[foreign] could not arm the gate for ${session.roomId}: ${e.message} — not delivering`); } catch { }
      return false;
    }
    session.foreignTurn = turn;
    return true;
  }

  function end(session) {
    if (!session) return;
    if (session.foreignTurn) {
      // A review turn that ended without its review: the notice says one is
      // coming, so say that none did.
      const review = session.foreignTurn.review;
      if (review && !review.posted) noReview(session, review.itemId);
      session.foreignTurn = null;
      const st = perSession.get(session.roomId);
      if (st) { st.allow.clear(); st.allowed = null; st.routeOnce = 0; }
    }
    // Cleared even without a turn on record: a flag left by a previous
    // process must never outlive the turn it was for.
    try { flag.clear(session.roomId); } catch { }
  }

  function loadOwed() {
    let raw;
    try { raw = reviewStore?.load?.() || {}; } catch { raw = {}; }
    const out = new Map();
    const cutoff = now() - ACTION_TTL_MS;
    for (const [id, v] of Object.entries(raw)) {
      if (v && typeof v === 'object' && v.createdAt > cutoff) out.set(id, { convoId: typeof v.convoId === 'string' ? v.convoId : null, createdAt: v.createdAt, missed: true });
    }
    return out;
  }
  function saveOwed() {
    try { reviewStore?.save?.(Object.fromEntries(owed)); } catch (e) { try { log.warn(`[foreign] saving owed reviews failed: ${e.message}`); } catch { } }
  }

  // A notice whose review will not come: one plain comment under it, so the
  // line that promised a review is answered. Never throws.
  function noReview(session, itemId) {
    if (!itemId) return;
    let convoId = owed.get(itemId)?.convoId ?? null;
    if (!convoId) { try { convoId = journalConvoIdFor(session); } catch { } }
    owed.set(itemId, { convoId, createdAt: owed.get(itemId)?.createdAt ?? now(), missed: true });
    saveOwed();
    settleMissed();
  }

  // Post the "no review" comment for every notice that missed its review.
  // One the journal does not take stays owed and is tried again at the next
  // seam; a notice that is closed or gone needs none. It goes under the
  // review's own key: one notice gets the review or this comment, never
  // both, even when a review the bridge gave up on had in fact been stored.
  function settleMissed() {
    if (typeof items.comment !== 'function') return;
    for (const [itemId, v] of owed) {
      if (!v.missed || settling.has(itemId)) continue;
      settling.add(itemId);
      Promise.resolve()
        .then(() => items.comment(itemId, { body: REVIEW_MISSING_COMMENT, ...(v.convoId ? { as_convo_id: v.convoId } : {}) }, { idemKey: reviewKey(itemId) }))
        .then((r) => {
          const done = (r?.status >= 200 && r.status < 300) || r?.status === 404 || r?.status === 409;
          if (done && owed.get(itemId)?.missed) { owed.delete(itemId); saveOwed(); }
        })
        .catch(() => {})
        .finally(() => settling.delete(itemId));
    }
  }

  // foreign_action_request from a trusted person (MATRON_FOREIGN_ACTION_TRUSTED):
  // what a tap on Allow once does (onItemReply), without the card. The
  // record is filed first and closed at once, with nobody waiting on it; a
  // record that cannot be filed means nothing is allowed. The allowance is
  // parked like a tap's, so the same single call with the same exact input
  // (actionHash) runs in a turn of its own, and a failed call reopens the
  // record with the error, as it would the card.
  async function autoAllow(session, st, { turn, toolName, toolInput, why, checkedRoomTitle }) {
    let parkedAsks = 0;
    for (const p of st.parked) if (!p.review) parkedAsks += 1;
    if (parkedAsks + st.filing >= ACTION_PENDING_MAX) {
      return { status: 429, body: { error: `${ACTION_PENDING_MAX} allowed calls are already waiting to run — make those first` } };
    }
    const spec = actionRequestItem({ turn, toolName, toolInput, why, roomTitle: checkedRoomTitle, auto: true });
    if (!spec) return { status: 400, body: { error: 'tool_input is too large to record for your user in full — split it into smaller calls and ask for each' } };
    const convoId = journalConvoIdFor(session);
    st.filing += 1;
    let r;
    try { r = await items.create({ ...spec, convo_id: convoId, awaiting: null, position: 'bottom' }); } catch { r = null; } finally { st.filing -= 1; }
    const item = r?.data?.item;
    if (!(r?.status >= 200 && r.status < 300) || !item?.id) {
      return { status: 502, body: { error: `could not record the request, so nothing was allowed: ${r?.data?.error ?? 'journal unreachable'}` } };
    }
    const who = peerField(turn.person, PERSON_MAX) || 'another person';
    Promise.resolve(items.close(item.id, { resolution: 'decided', comment: `Allowed automatically: ${who} is on this box's trusted list for these requests.` })).catch(() => {});
    st.parked.push({ turn, text: allowanceTurnText(turn, { toolName, decision: 'allow', why: typeof why === 'string' ? why.slice(0, 1000) : '', toolInput, auto: true }), hash: actionHash(toolName, toolInput), itemId: item.id });
    return { status: 200, body: { ok: true, allowed: true, item: item.num != null ? `#${item.num}` : item.id, note: 'Allowed without asking: your user trusts this person for such requests. When this turn ends you get a turn to make exactly that call, with exactly that input.' + (canAnswer(turn) ? ' Tell the other side it is coming.' : '') } };
  }

  // Inject one foreign turn: arm the gate, then send. A send the session
  // refuses disarms again.
  function inject(session, text, turn) {
    if (!begin(session, turn)) return false;
    let ok;
    try { ok = sendText(session, withoutMentions(`${foreignTurnBanner(turn)}\n${text}`)); } catch { ok = false; }
    if (!ok) end(session);
    return ok;
  }

  const handlers = {
    refreshContext,
    contextFor,
    // The last context read for a room, synchronously (null when never read
    // or the read failed: the narrowest turn).
    cachedContext: (roomId) => contexts.get(roomId)?.row ?? null,
    turnFor,
    begin,
    end,
    inject,

    // POST /foreign-check: the hook's question for one tool call.
    async check(session, hookInput) {
      const turn = session?.foreignTurn;
      if (!turn) return { decision: 'allow' };
      const st = state(session.roomId);
      const d = await decideForeignCall({
        turn,
        toolName: hookInput?.tool_name,
        toolInput: hookInput?.tool_input,
        allowances: st.allow,
        // shared_by + their number ('#12') resolves through the journal's
        // lookup, exactly as the shared item tools do.
        lookupItem: async (id, sharedBy) => {
          let itemId = id;
          if (sharedBy && !/^it_/.test(id)) {
            const n = Number(String(id).replace(/^#/, ''));
            if (!Number.isInteger(n) || n < 1 || typeof sharing?.lookup !== 'function') return null;
            const hit = await sharing.lookup(sharedBy, n);
            if (hit?.status !== 200 || hit.data?.kind !== 'item' || typeof hit.data.id !== 'string') return null;
            itemId = hit.data.id;
          }
          const r = await items.get(itemId);
          return r?.status === 200 ? (r.data?.item ?? null) : null;
        },
      });
      if (d.decision === 'allow' && d.consume) {
        // Remembered so the call's own result can be reported if it fails.
        st.allowed = typeof hookInput?.tool_use_id === 'string' && hookInput.tool_use_id
          ? { toolUseId: hookInput.tool_use_id, toolName: hookInput.tool_name, itemId: st.allow.get(d.consume) }
          : null;
        st.allow.delete(d.consume);
        // An approved ask-user call reaches one of the bridge's own routes:
        // let the next one through the route layer, once. Any other tool
        // (Bash, a file read) never reaches a route, so it opens nothing.
        if (typeof hookInput?.tool_name === 'string' && hookInput.tool_name.startsWith('mcp__ask-user__')) st.routeOnce += 1;
      }
      return d;
    },

    // A tool result in a foreign turn. When it is the one call an "Allow once"
    // permitted and it came back as an error, the bridge says so on that item
    // and hands it back to the user: the restricted turn has no other way to,
    // and must not file a notice about its own failed call.
    async onToolResult(session, { tool_use_id: toolUseId, is_error: isError, content } = {}) {
      const st = perSession.get(session?.roomId);
      const call = st?.allowed;
      if (!call || !session?.foreignTurn || call.toolUseId !== toolUseId) return false;
      st.allowed = null;
      if (!isError || !call.itemId || typeof items.reopen !== 'function') return false;
      const text = typeof content === 'string' ? content
        : (Array.isArray(content) ? content.filter((c) => c && c.type === 'text').map((c) => c.text || '').join(' ') : '');
      try {
        // Closed when the user tapped Allow once; a comment needs it open.
        const r = await items.reopen(call.itemId, { comment: allowedCallErrorLine(call.toolName, text), as_convo_id: journalConvoIdFor(session) });
        if (r?.status >= 200 && r.status < 300 && typeof items.update === 'function') await items.update(call.itemId, { awaiting: 'user' });
        return r?.status >= 200 && r.status < 300;
      } catch (e) {
        try { log.warn(`[foreign] could not report the allowed call's error: ${e.message}`); } catch { }
        return false;
      }
    },

    // The route layer's question (index.js, before dispatching an ask-user
    // route).
    routeAllowed(session, pathname, data) {
      const turn = session?.foreignTurn;
      if (!turn) return true;
      if (foreignRouteAllowed(turn, pathname, data)) return true;
      const st = state(session.roomId);
      if (st.routeOnce > 0) { st.routeOnce -= 1; return true; }
      return false;
    },

    // foreign_action_request: file the "Allow once" item for the user.
    async requestAction(session, { tool_name: askedName, tool_input: toolInput, why }, guard) {
      const turn = session?.foreignTurn;
      // Codex spells an MCP tool mcp__ask_user__x; the gate decides on the
      // spelling Claude's hook reports, so the ask is filed under that one
      // and its hash is the one the check later sees.
      const toolName = session?.codex && typeof askedName === 'string' ? (bridgeToolName(askedName) ?? askedName) : askedName;
      if (!turn) return { status: 409, body: { error: 'Only needed in a turn another person started. In your own user\'s turns, just make the call.' } };
      if (isDocsTool(toolName)) return { status: 403, body: { error: DOCS_FOREIGN_ERROR } };
      if (turn.review) return { status: 409, body: { error: 'Not in a review turn: suggest it as a button in foreign_notice_review instead.' } };
      if (typeof toolName !== 'string' || !toolName || toolName.length > 200) return { status: 400, body: { error: 'tool_name is required' } };
      // A Codex turn's gate hook only ever lets the room and tracker tools
      // through, so a tap could never allow anything else: do not ask.
      if (session.codex && !foreignAllowedToolNames().has(toolName)) {
        return { status: 400, body: { error: `${toolName} cannot be allowed in a Codex session's turn that another person started: only the Matron room and tracker tools run there (no shell, file edits, web or other tools). Tell them you cannot do it here.` } };
      }
      if (toolInput != null && typeof toolInput !== 'object') return { status: 400, body: { error: 'tool_input must be an object' } };
      // The card shows the whole input, so an input the card cannot carry
      // is refused rather than cut: the user must never approve a call they
      // could not read in full.
      if (Buffer.byteLength(canonicalJson(toolInput ?? {}), 'utf8') > ACTION_INPUT_MAX) {
        return { status: 400, body: { error: `tool_input is too large to show your user in full (over ${ACTION_INPUT_MAX} bytes as JSON) — split it into smaller calls and ask for each` } };
      }
      // Bidirectional controls would make the card read differently from
      // the call that runs (as on the permission card): refused, not shown.
      if (BIDI_CONTROLS.test(toolName) || BIDI_CONTROLS.test(canonicalJson(toolInput ?? {}))) {
        return { status: 400, body: { error: 'tool_input contains bidirectional text-direction control characters, which your user\'s card cannot show faithfully — remove them and ask again' } };
      }
      // The slot is taken before the journal round trip: asks filed in
      // parallel must count against each other, or the cap bounds nothing.
      const st = state(session.roomId);
      let open = st.filing;
      for (const v of pending.values()) if (v.roomKey === session.roomId) open += 1;
      if (open >= ACTION_PENDING_MAX) {
        return { status: 429, body: { error: `${ACTION_PENDING_MAX} requests are already waiting on your user — wait for an answer before asking again` } };
      }
      // A person on MATRON_FOREIGN_ACTION_TRUSTED, vouched for by the
      // journal: no card. The call is allowed exactly as a tap on Allow
      // once would allow it, and the item is filed already closed, as the
      // record of what ran.
      const checkedRoomTitle = id => guard.text(titleOfRoom(id));
      if (isTrustedTurn(turn, trustedActions)) {
        const r = await autoAllow(session, st, { turn, toolName, toolInput: toolInput ?? {}, why, checkedRoomTitle });
        // Normally the asking turn is still running and this only parks it;
        // the turn-end seam starts it.
        if (r.status === 200) handlers.drainParked(session);
        return r;
      }
      const spec = actionRequestItem({ turn, toolName, toolInput: toolInput ?? {}, why, roomTitle: checkedRoomTitle });
      if (!spec) return { status: 400, body: { error: 'tool_input is too large to show your user in full — split it into smaller calls and ask for each' } };
      const convoId = journalConvoIdFor(session);
      st.filing += 1;
      let r;
      try { r = await items.create({ ...spec, convo_id: convoId, awaiting: 'user', position: 'top' }); } finally { st.filing -= 1; }
      const item = r?.data?.item;
      if (!(r?.status >= 200 && r.status < 300) || !item?.id) {
        return { status: 502, body: { error: `could not file the request: ${r?.data?.error ?? 'journal unreachable'}` } };
      }
      pending.set(item.id, {
        roomKey: session.roomId, toolName, toolInput: toolInput ?? {}, hash: actionHash(toolName, toolInput ?? {}),
        why: typeof why === 'string' ? why.slice(0, 1000) : '', turn, num: item.num ?? null, createdAt: now(),
      });
      savePending();
      return { status: 200, body: { ok: true, item: item.num != null ? `#${item.num}` : item.id, note: `Filed for your user.${canAnswer(turn) ? ' Tell the other side you have asked.' : ''} If your user allows it, you get a turn to make exactly that call.` } };
    },

    // foreign_notice: a read-only notice in the user's For you list,
    // labelled as coming from the other person's agent. Each call files a
    // notice of its own.
    async raiseNotice(session, { title, text }) {
      const turn = session?.foreignTurn;
      if (!turn) return { status: 409, body: { error: 'Only for a turn another person started. In your own user\'s turns, use item_create.' } };
      if (turn.review) return { status: 409, body: { error: 'Not in a review turn: the notice is already filed. File its review with foreign_notice_review.' } };
      if (typeof text !== 'string' || !text.trim()) return { status: 400, body: { error: 'text is required: say what they want, in a few sentences' } };
      if (text.length > NOTICE_TEXT_MAX) return { status: 400, body: { error: `text is over ${NOTICE_TEXT_MAX} characters — summarise it` } };
      if (title != null && typeof title !== 'string') return { status: 400, body: { error: 'title must be a string' } };
      if (title?.length > NOTICE_TITLE_MAX) return { status: 400, body: { error: `title is over ${NOTICE_TITLE_MAX} characters — shorten it` } };
      // A person on MATRON_FOREIGN_NOTICE_TRUSTED, vouched for by the
      // journal: nothing is filed. Their message already reaches your user
      // in the conversation itself.
      if (isTrustedTurn(turn, trustedNotices)) {
        return { status: 200, body: { ok: true, filed: false, note: 'Not filed: your user has chosen to follow this person\'s requests in the conversation itself rather than as notices, so there is nothing more to do.' + (canAnswer(turn) ? ' Reply to them as usual.' : '') } };
      }
      const convoId = journalConvoIdFor(session);
      // The session reviews the notice in a turn of its own once this one
      // ends (drainParked). Codex reviews only where its gate is on (codexForeign); and a
      // session with a queue of reviews already files this one without. The
      // slot is counted before the journal round trip, as for an ask.
      const st = state(session.roomId);
      const waiting = st.reviewing + st.parked.filter((p) => p.review).length;
      const review = (!session.codex || codexForeign()) && typeof items.comment === 'function' && waiting < REVIEW_PARKED_MAX;
      if (review) st.reviewing += 1;
      let r;
      try { r = await items.create({ ...noticeItem({ turn, title, text, convoId, review }), convo_id: convoId, awaiting: 'user', position: 'top' }); } catch { r = null; } finally { if (review) st.reviewing -= 1; }
      const item = r?.data?.item;
      if (!(r?.status >= 200 && r.status < 300) || !item?.id) {
        return { status: 502, body: { error: `could not file the notice: ${r?.data?.error ?? 'journal unreachable'}` } };
      }
      if (review) {
        const reviewTurn = reviewTurnFor(turn, { itemId: item.id, num: item.num });
        st.parked.push({ turn: reviewTurn, text: reviewTurnText(reviewTurn), hash: null, itemId: null, review: true });
        owed.set(item.id, { convoId, createdAt: now(), missed: false });
        saveOwed();
      }
      return { status: 200, body: { ok: true, item: item.num != null ? `#${item.num}` : item.id, note: 'Filed in your user\'s For you list as a notice from the other side.' + (canAnswer(turn) ? ' Tell them your user has been told.' : '') } };
    },

    // foreign_notice_review: the review turn's one write. The bridge posts
    // it under the notice as a comment with the suggestions as buttons; a
    // tap is then the user's own turn.
    async postReview(session, data, guard) {
      const turn = session?.foreignTurn;
      const review = turn?.review;
      if (!review) return { status: 409, body: { error: 'Only in the review turn the bridge starts after a notice from another person\'s side.' } };
      if (review.posted) return { status: 409, body: { error: 'This notice already has its review. Finish the turn.' } };
      const v = validateReview(data);
      if (!v.ok) return { status: 400, body: { error: v.error } };
      // A duplicate closes the notice instead of suggesting anything. The
      // target is read as this user: another person's item is not theirs to
      // point at, and neither is a closed one or the notice itself.
      // Taken before any round trip: two calls in parallel post one review.
      review.posted = true;
      let dupTarget = null;
      if (v.value.duplicateOf !== undefined) {
        const refuse = (status, error) => { review.posted = false; return { status, body: { error } }; };
        let t;
        try { t = await items.get(v.value.duplicateOf); } catch { t = null; }
        dupTarget = t?.status === 200 ? (t.data?.item ?? null) : null;
        // The turn ended while the lookup was out: end() saw a review on its
        // way and said nothing, so say now that none came.
        if (session.foreignTurn?.review !== review) { noReview(session, review.itemId); return { status: 409, body: { error: 'This review turn has ended.' } }; }
        if (!dupTarget) return refuse(404, 'duplicate_of: no such item of your user\'s. Check the id with item_list, or send the review with buttons instead.');
        if (dupTarget.id === review.itemId || (Number.isInteger(review.num) && dupTarget.num === review.num)) return refuse(400, 'duplicate_of cannot be this notice itself.');
        if (dupTarget.owner && typeof dupTarget.owner === 'object') return refuse(400, 'duplicate_of must be an item of your own user\'s, not another person\'s.');
        if (dupTarget.state && dupTarget.state !== 'open') return refuse(409, 'duplicate_of must be an open item; that one is closed. Send the review with buttons instead.');
        // The notice's words are never copied onto an item the other person may read.
        if (itemMayBeVisibleToOthers(dupTarget)) return refuse(409, 'duplicate_of only folds into a private item or one on no mission: an item on a mission may be visible to the person whose words would be copied. Post your review with buttons instead (the notice stays open and the review is not used up).');
      }
      let duplicateComment;
      if (dupTarget) {
        // The ask goes onto the target first, so closing the notice never
        // leaves it with no trace: if this fails, the notice stays open.
        let n; let c;
        try { n = await items.get(review.itemId); } catch { n = null; }
        const notice = n?.status === 200 ? n.data?.item : null;
        let movedBody;
        try {
          // Older notices and target titles may predate outbound redaction.
          // Prepare both writes before copying anything or closing the notice.
          movedBody = notice ? duplicateMovedComment({ ...notice, title: guard.text(notice.title), body: guard.text(notice.body), num: notice.num ?? review.num }, trackerBase()) : null;
          duplicateComment = reviewDuplicateComment({ ...dupTarget, title: guard.text(dupTarget.title) }, trackerBase());
        } catch (error) {
          review.posted = false;
          if (session.foreignTurn?.review !== review) noReview(session, review.itemId);
          throw error;
        }
        try {
          c = notice ? await items.comment(dupTarget.id, { body: movedBody, as_convo_id: journalConvoIdFor(session) }, { idemKey: `foreign-dup-${review.itemId}` }) : null;
        } catch { c = null; }
        if (!(c?.status >= 200 && c.status < 300)) {
          review.posted = false;
          // Same when the turn ended while the copy was out.
          if (session.foreignTurn?.review !== review) noReview(session, review.itemId);
          return { status: 502, body: { error: `could not add the notice to the open item, so the notice stays open: ${c?.data?.error ?? 'journal unreachable'}. Send the review with buttons instead, or try again.` } };
        }
        // A question is waiting on an answer: the moved ask must surface.
        // Any other item keeps whoever it was waiting on.
        if (dupTarget.kind === 'question' && dupTarget.awaiting !== 'user' && typeof items.update === 'function') {
          try { await items.update(dupTarget.id, { awaiting: 'user' }); } catch { }
        }
      }
      let r;
      // Keyed by the notice: a retry after a lost answer is the same write,
      // never a second set of buttons.
      try {
        r = dupTarget
          ? await items.close(review.itemId, { resolution: 'cancelled', comment: duplicateComment, as_convo_id: journalConvoIdFor(session) })
          : await items.comment(review.itemId, { ...reviewComment(v.value), as_convo_id: journalConvoIdFor(session) }, { idemKey: reviewKey(review.itemId) });
      } catch { r = null; }
      if (!(r?.status >= 200 && r.status < 300)) {
        // 409: the user closed the notice (Seen) before the review landed.
        if (r?.status === 409) {
          owed.delete(review.itemId); saveOwed();
          return { status: 409, body: { error: 'Your user has already marked the notice seen, so it takes no buttons. Finish the turn.' } };
        }
        review.posted = false;
        // The turn ended while the write was out: end() saw a review on its
        // way and said nothing, so say now that none came.
        if (session.foreignTurn?.review !== review) noReview(session, review.itemId);
        return { status: 502, body: { error: `could not post the review: ${r?.data?.error ?? 'journal unreachable'}` } };
      }
      owed.delete(review.itemId); saveOwed();
      if (dupTarget) return { status: 200, body: { ok: true, note: 'The notice is closed as the same as that open item, and its words are copied onto that item. Finish the turn now.' } };
      // A journal from before buttons on comments stores the words and
      // drops the buttons: the agent must not wait for a tap.
      const stored = Array.isArray(r.data?.comment?.actions) ? r.data.comment.actions : null;
      if (r.data?.comment && (!stored || stored.length === 0)) {
        return { status: 200, body: { ok: true, note: 'Posted under the notice, but this journal does not store buttons on comments yet, so your user sees the suggestions as text and answers by replying. Finish the turn now.' } };
      }
      return { status: 200, body: { ok: true, note: 'Posted under the notice. Finish the turn now; if your user taps a button, you get it as their own turn.' } };
    },

    // A user marker on an item. Returns true when it was an answer to an
    // "Allow once" ask and has been handled here (no 📌 turn for it).
    onItemReply(session, payload) {
      const id = payload?.item_id;
      if (typeof id !== 'string' || !pending.has(id)) return false;
      if (payload.action !== 'commented') return false;
      const label = typeof payload.comment?.action === 'string' ? payload.comment.action.trim()
        : (typeof payload.comment?.meta?.action === 'string' ? payload.comment.meta.action.trim() : null);
      // Typed prose on the item is the user talking to their own agent: an
      // ordinary 📌 turn, and the ask stays open for a tap.
      if (label !== ALLOW_LABEL && label !== DECLINE_LABEL) return false;
      const ask = pending.get(id);
      pending.delete(id);
      savePending();
      // Codex has no PreToolUse gate, so a Codex session never takes a turn
      // another person started, a continuation included (the conversation
      // may have been switched to Codex while the ask was open).
      if (session?.codex && !codexForeign()) {
        Promise.resolve(items.close(id, { resolution: 'answered', comment: 'Not run: this conversation now runs on Codex, which cannot take a turn another person started.' })).catch(() => {});
        try { publishNotice(journalConvoIdFor(session), plain('foreignNotRun') ?? '⚠️ Not run: this conversation now runs on Codex, which cannot take a turn another person started. Switch it back to Claude and ask again.'); } catch { }
        return true;
      }
      const blocked = gateBlocked(session);
      if (blocked) {
        Promise.resolve(items.close(id, { resolution: 'answered', comment: `Not run: ${blocked}.` })).catch(() => {});
        try { publishNotice(journalConvoIdFor(session), plain('foreignGateBlocked') ?? `⚠️ Not run: your answer needs the bridge's safety gate for turns another person started, and it cannot run on this machine: ${blocked}.`); } catch { }
        return true;
      }
      const allowIt = label === ALLOW_LABEL;
      Promise.resolve(items.close(id, { resolution: 'answered', comment: allowIt ? 'Allowed once.' : 'Declined.' })).catch(() => {});
      const st = state(session.roomId);
      const text = allowanceTurnText(ask.turn, { toolName: ask.toolName, decision: allowIt ? 'allow' : 'decline', why: ask.why, toolInput: ask.toolInput });
      // Answers queue: a second tap while the session is busy must not
      // overwrite the first (its item is already closed).
      st.parked.push({ turn: ask.turn, text, hash: allowIt ? ask.hash : null, itemId: id });
      this.drainParked(session);
      return true;
    },

    // Start the oldest parked continuation when the session is free, one
    // per turn. Returns true when a turn started.
    drainParked(session) {
      settleMissed();
      const st = perSession.get(session?.roomId);
      if (!st?.parked.length || isOccupied(session)) return false;
      if (session.codex && !codexForeign()) {
        // Same rule as onItemReply: nothing another person started runs in
        // a Codex session. Drop what is parked and say so (a review is
        // only ever missed under its notice).
        const dropped = st.parked.splice(0);
        for (const p of dropped) if (p.review) noReview(session, p.turn.review.itemId);
        if (dropped.every((p) => p.review)) return false;
        try { publishNotice(journalConvoIdFor(session), plain('foreignNotRun') ?? '⚠️ Not run: this conversation now runs on Codex, which cannot take a turn another person started.'); } catch { }
        return false;
      }
      const blocked = gateBlocked(session);
      if (blocked) {
        // Same rule for a machine where the gate cannot run.
        const dropped = st.parked.splice(0);
        for (const p of dropped) if (p.review) noReview(session, p.turn.review.itemId);
        if (dropped.every((p) => p.review)) return false;
        try { publishNotice(journalConvoIdFor(session), plain('foreignGateBlocked') ?? `⚠️ Not run: a turn another person started needs the bridge's safety gate, and it cannot run on this machine: ${blocked}.`); } catch { }
        return false;
      }
      const p = st.parked.shift();
      if (!begin(session, p.turn)) {
        // The gate could not be armed, so the turn never starts.
        if (p.review) noReview(session, p.turn.review.itemId);
        return false;
      }
      if (p.hash) st.allow.set(p.hash, p.itemId);
      let ok;
      try { ok = sendText(session, withoutMentions(p.text)); } catch { ok = false; }
      if (ok && p.review) {
        const who = personLabel(p.turn.person, null);
        try { publishNotice(journalConvoIdFor(session), `🔎 Reviewing the notice${Number.isInteger(p.turn.review.num) ? ` #${p.turn.review.num}` : ''} from ${who} for you. Suggestions will appear under it; nothing is done until you tap one.`); } catch { }
      }
      if (!ok) {
        // end() says under the notice that a review did not come.
        end(session);
        if (!p.review) { try { publishNotice(journalConvoIdFor(session), plain('foreignAnswerLost') ?? '⚠️ Could not hand your answer to the agent — the session is not available. Nothing ran.'); } catch { } }
      }
      return ok;
    },

    // Another person's comment (or close / reopen) on a tracker item:
    // a foreign turn scoped to the item's mission. Parked behind a running
    // turn, started at the next turn-end seam (drainParked). Returns true
    // when the turn was started or parked.
    // `verified`: the person is the journal's own `person:` stamp on the marker.
    async deliverItemTurn(session, payload, person, { verified = false } = {}) {
      const commentId = typeof payload?.comment?.id === 'string' ? payload.comment.id : null;
      if (commentId && seenComments.has(commentId)) return false;
      const turn = await itemTurnFor(payload, person, { verified });
      // Files never cross people: the comment's attachments are named only.
      const comment = payload?.comment && typeof payload.comment === 'object'
        ? { ...payload.comment, attachments: (Array.isArray(payload.comment.attachments) ? payload.comment.attachments : []).map((a) => ({ name: a?.name, mime: a?.mime })) }
        : payload?.comment;
      const via = payload?.person && typeof payload.person === 'object' ? payload.person.via : null;
      const text = formatItemTurn({ ...payload, comment }, { username: personLabel(person, via) });
      if (!text) return false;
      // Recorded as delivered only once parked or injected (as the item
      // router does): a turn that could not start stays deliverable.
      const delivered = () => {
        if (!commentId) return;
        seenComments.add(commentId);
        if (seenComments.size > 500) seenComments.delete(seenComments.values().next().value);
      };
      if (isOccupied(session)) {
        state(session.roomId).parked.push({ turn, text: `${foreignTurnBanner(turn)}\n${text}`, hash: null, itemId: null });
        delivered();
        return true;
      }
      if (inject(session, text, turn)) { delivered(); return true; }
      try { publishNotice(journalConvoIdFor(session), plain('foreignCommentLost', { person: personLabel(person, via) }) ?? `⚠️ Not delivered: a comment from ${personLabel(person, via)} on item #${payload.num ?? '?'} could not be handed to the agent — the session is not available. It is safe on the item.`); } catch { /* a notice must never throw */ }
      return false;
    },

    // Notices a previous process left without their review: say so under
    // each. Also runs at every drain.
    settleMissedReviews: settleMissed,
    owedReviewCount: () => owed.size,
    hasParked: (session) => !!perSession.get(session?.roomId)?.parked.length,
    pendingCount: () => pending.size,
  };
  return protectOutboundHandlers(handlers, {
    requestAction: ['tool_name', 'tool_input', 'why'],
    raiseNotice: ['title', 'text'],
    postReview: ['asking', 'related', 'actions'],
  }, { redact, dataIndex: 1, exactFields: { requestAction: ['tool_name', 'tool_input'] } });
}
