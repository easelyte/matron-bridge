import { describe, it, expect } from 'vitest';
import { createSessionControlHandlers, USER_ONLY_CARRY_ON, userOnlyCarryOnRefusal } from '../lib/session-control-client.js';

function fixture({ coordinator = true, send = true, zoneFor } = {}) {
  const sent = [];
  const notices = [];
  const sessions = new Map([['!coord', { alive: true, coordinator, journalConvoId: 'coord-convo' }], ['!plain', { alive: true, coordinator: false, journalConvoId: 'plain-convo' }]]);
  const publisher = { sendRoomOp: (f) => { if (send) sent.push(f); return send; } };
  const h = createSessionControlHandlers({ sessions, publisher, zoneFor, journalConvoIdFor: (s) => s.journalConvoId, notify: (c, t) => notices.push([c, t]), pendingTimeoutMs: 100 });
  return { h, sent, notices, sessions };
}

describe('session control client', () => {
  it('formats the schedule in the receiving session\'s zone', async () => {
    const { h, sent, notices } = fixture({ zoneFor: s => s.coordinator ? 'Europe/Berlin' : 'UTC' });
    const pending = h.carryOn({ roomId: '!coord', target_convo_id: 'tgt', message: 'go', when: 'after_limit_reset' });
    const request_id = sent[0].request_id;
    h.onSessionControlFrame({ kind: 'session_control', event: 'sent', request_id });
    await pending;
    h.onSessionControlFrame({ kind: 'session_control', event: 'result', request_id, ok: true,
      result: { applied: 'scheduled', at: '2026-09-29T15:00:00Z' } });
    expect(notices[0][1]).toContain('scheduled for 5:00 PM Berlin');
  });

  it('refuses a non-Coordinator caller, a missing target, and self', async () => {
    const { h } = fixture();
    expect((await h.compact({ roomId: '!plain', target_convo_id: 'x' })).status).toBe(403);
    expect((await h.compact({ roomId: '!nope', target_convo_id: 'x' })).status).toBe(404);
    expect((await h.compact({ roomId: '!coord' })).status).toBe(400);
    expect((await h.compact({ roomId: '!coord', target_convo_id: 'coord-convo' })).status).toBe(400);
    expect((await h.carryOn({ roomId: '!coord', target_convo_id: 'coord-convo', message: 'go' })).status).toBe(400);
    expect((await h.setModel({ roomId: '!coord', target_convo_id: 'x' })).status).toBe(400);
    expect((await h.carryOn({ roomId: '!coord', target_convo_id: 'x' })).status).toBe(400);
  });
  it('accepts a caller the journal names as the Coordinator though it spawned before the role was known', async () => {
    const sent = [];
    // Spawned ordinary (coordinator:false) while GET /coordinator had not answered.
    const sessions = new Map([['!coord', { alive: true, coordinator: false, journalConvoId: 'coord-convo' }], ['!plain', { alive: true, coordinator: false, journalConvoId: 'plain-convo' }]]);
    const journalSays = 'coord-convo';
    const h = createSessionControlHandlers({
      sessions,
      publisher: { sendRoomOp: (f) => { sent.push(f); return true; } },
      journalConvoIdFor: (s) => s.journalConvoId,
      isCoordinator: (s, convoId) => s?.coordinator === true || convoId === journalSays,
      pendingTimeoutMs: 20,
    });
    await h.compact({ roomId: '!coord', target_convo_id: 'tgt' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ op: 'session_control', from_convo_id: 'coord-convo', action: 'compact' });
    expect((await h.compact({ roomId: '!plain', target_convo_id: 'tgt' })).status).toBe(403);
    expect(sent).toHaveLength(1);
  });
  it('sends the op and answers on the sent ack; the result frame becomes a notice in the Coordinator chat', async () => {
    const { h, sent, notices } = fixture();
    const p = h.setModel({ roomId: '!coord', target_convo_id: 'tgt', model: 'sonnet', agent: 'claude', reason: 'limit hit' });
    await new Promise((r) => setTimeout(r, 5));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ op: 'session_control', from_convo_id: 'coord-convo', target_convo_id: 'tgt', action: 'set_model', model: 'sonnet', agent: 'claude', reason: 'limit hit' });
    const rid = sent[0].request_id;
    h.onSessionControlFrame({ kind: 'session_control', event: 'sent', request_id: rid, target_waking: true });
    const res = await p;
    expect(res).toEqual({ status: 200, body: { sent: true, request_id: rid, target_waking: true } });
    h.onSessionControlFrame({ kind: 'session_control', event: 'result', request_id: rid, ok: true, result: { applied: 'deferred', box: 'box-a' } });
    expect(notices).toEqual([['coord-convo', '⏳ Session model switch on box-a parked: the session is busy; it applies at its next idle point.']]);
    // a duplicate result is ignored
    h.onSessionControlFrame({ kind: 'session_control', event: 'result', request_id: rid, ok: true, result: { applied: 'now' } });
    expect(notices).toHaveLength(1);
    expect(h._inflightCount()).toBe(0);
  });
  it('a carry-on carries the causes of the Coordinator\'s turn; other actions do not', async () => {
    const sent = [];
    const causes = [{ kind: 'user_message', ref: 'coord-convo:12', at: 1 }];
    // The causes come from the turn the bridge is running, never the request body.
    const sessions = new Map([['!coord', { alive: true, coordinator: true, journalConvoId: 'coord-convo', currentTurn: { causes, startedAt: 1 } }]]);
    const h2 = createSessionControlHandlers({ sessions, publisher: { sendRoomOp: (f) => { sent.push(f); return true; } }, journalConvoIdFor: (x) => x.journalConvoId, pendingTimeoutMs: 20 });
    await h2.carryOn({ roomId: '!coord', target_convo_id: 'tgt', message: 'go', causes: [{ kind: 'routine', ref: 'forged' }] });
    expect(sent[0]).toMatchObject({ action: 'carry_on', causes });
    await h2.compact({ roomId: '!coord', target_convo_id: 'tgt' });
    expect('causes' in sent[1]).toBe(false);
    // A turn with no causes sends none.
    sessions.get('!coord').currentTurn = null;
    await h2.carryOn({ roomId: '!coord', target_convo_id: 'tgt', message: 'go' });
    expect('causes' in sent[2]).toBe(false);
  });
  it('tells the Coordinator to ask the user first when a carry-on is refused for a user-only box', async () => {
    const { h, sent } = fixture();
    const p = h.carryOn({ roomId: '!coord', target_convo_id: 'tgt', message: 'go' });
    await new Promise((r) => setTimeout(r, 5));
    expect(h.onOpError({ code: 'forbidden', ref: 'session_control', detail: 'user_only', requestId: sent[0].request_id })).toBe(true);
    const r = await p;
    expect(r.status).toBe(403);
    expect(r.body.error).toBe(USER_ONLY_CARRY_ON);
  });
  it('says what else started the turn when the user\'s tap reached a turn already running', async () => {
    const { h, sent, sessions } = fixture();
    sessions.get('!coord').currentTurn = { causes: [{ kind: 'room_message', ref: 'room:r@5', at: 1 }, { kind: 'item_tap', ref: 'item:7@x', at: 2 }], startedAt: 1 };
    const p = h.carryOn({ roomId: '!coord', target_convo_id: 'tgt', message: 'go' });
    await new Promise((r) => setTimeout(r, 5));
    h.onOpError({ code: 'forbidden', ref: 'session_control', detail: 'user_only', requestId: sent[0].request_id });
    const r = await p;
    expect(r.status).toBe(403);
    expect(r.body.error).toContain('was started by a room message as well as the user\'s reply');
    expect(r.body.error).toContain('Do not retry in this turn');
    expect(r.body.error).not.toContain('room:r@5');
  });
  it('words the user-only refusal by what started the turn', () => {
    expect(userOnlyCarryOnRefusal(null)).toBe(USER_ONLY_CARRY_ON);
    expect(userOnlyCarryOnRefusal([{ kind: 'routine' }])).toBe(USER_ONLY_CARRY_ON);
    expect(userOnlyCarryOnRefusal([{ kind: 'item_tap' }, { kind: 'alert' }, { kind: 'alert' }, { kind: 'other' }]))
      .toContain('was started by an alert and something else as well as the user\'s reply');
    expect(userOnlyCarryOnRefusal([{ kind: 'item_tap' }])).toContain('at most ten minutes old');
    // A typed message leaves no button to offer again.
    expect(userOnlyCarryOnRefusal([{ kind: 'item_tap' }])).toContain('same button on the same item');
    for (const causes of [[{ kind: 'user_message' }], [{ kind: 'user_message' }, { kind: 'reminder' }]]) {
      expect(userOnlyCarryOnRefusal(causes)).toContain('File a question item');
      expect(userOnlyCarryOnRefusal(causes)).not.toContain('same button');
    }
  });
  it('maps journal error frames to HTTP statuses and times out without an ack', async () => {
    const { h, sent } = fixture();
    const p = h.carryOn({ roomId: '!coord', target_convo_id: 'tgt', message: 'go', when: 'after_limit_reset' });
    await new Promise((r) => setTimeout(r, 5));
    expect(sent[0]).toMatchObject({ action: 'carry_on', message: 'go', when: 'after_limit_reset' });
    expect(h.onOpError({ code: 'forbidden', ref: 'session_control', detail: 'not_coordinator', requestId: sent[0].request_id })).toBe(true);
    expect((await p).status).toBe(403);
    const p2 = h.compact({ roomId: '!coord', target_convo_id: 'tgt' });
    await new Promise((r) => setTimeout(r, 5));
    h.onOpError({ code: 'not_found', ref: 'session_control', requestId: sent[1].request_id });
    expect((await p2).status).toBe(404);
    const p3 = h.compact({ roomId: '!coord', target_convo_id: 'tgt' });
    expect((await p3).status).toBe(504);
    expect(h.onOpError({ code: 'x', ref: 'spawn_request' })).toBe(false);
    // an older journal keys the error by ref alone
    const p4 = h.compact({ roomId: '!coord', target_convo_id: 'tgt' });
    await new Promise((r) => setTimeout(r, 5));
    expect(h.onOpError({ code: 'not_found', ref: sent[3].request_id })).toBe(true);
    expect((await p4).status).toBe(404);
  });
  it('a compact aimed at the Coordinator\'s own conversation runs compact_self instead of being refused', async () => {
    const calls = [];
    const sessions = new Map([['!coord', { alive: true, coordinator: true, journalConvoId: 'coord-convo' }]]);
    const h = createSessionControlHandlers({ sessions, publisher: { sendRoomOp: () => { throw new Error('must not reach the journal'); } }, journalConvoIdFor: (s) => s.journalConvoId, compactSelf: async (d) => { calls.push(d); return { status: 200, body: { ok: true, parked: true } }; } });
    expect(await h.compact({ roomId: '!coord', target_convo_id: 'coord-convo', reason: 'at 31%' })).toEqual({ status: 200, body: { ok: true, parked: true } });
    expect(calls).toEqual([{ roomId: '!coord', reason: 'at 31%' }]);
    expect((await h.carryOn({ roomId: '!coord', target_convo_id: 'coord-convo', message: 'go' })).status).toBe(400);
  });
  it('answers 502 when the journal socket is down', async () => {
    const { h } = fixture({ send: false });
    expect((await h.compact({ roomId: '!coord', target_convo_id: 'tgt' })).status).toBe(502);
  });
});
