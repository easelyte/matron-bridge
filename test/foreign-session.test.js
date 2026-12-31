import { describe, it, expect, vi } from 'vitest';
import { createForeignSessions, ALLOW_LABEL, DECLINE_LABEL, ACTION_TTL_MS } from '../lib/foreign-session.js';
import { actionHash, ACTION_INPUT_MAX, ACTION_PENDING_MAX } from '../lib/foreign-turn.js';

// The stateful half of foreign turns: arming the gate, one-shot approvals,
// the "Allow once" asks and the taps that answer them.
function rig({ busy = false, setThrows = false, stored = {}, roomTitle = undefined, trusted = undefined, createFails = false } = {}) {
  const sent = [];
  const notices = [];
  const flags = new Set();
  const created = [];
  const closed = [];
  let saved = stored;
  const occupied = { v: busy };
  const fs = createForeignSessions({
    sharing: { personRoom: vi.fn(async (roomId) => (roomId === 'room-1'
      ? { status: 200, data: { person_room: { role: 'owner', person: 'tim', room_id: 'room-1', mission: { id: 'mi_1', num: 7, owner: 'alice', title: 'Launch' } } } }
      : { status: 404, data: { error: 'not_found' } })) },
    items: {
      get: async (id) => ({ status: 200, data: { item: { id, mission_id: id === 'it_in' ? 'mi_1' : 'mi_x' } } }),
      create: async (body) => { if (createFails) return { status: 503, data: { error: 'down' } }; created.push(body); return { status: 201, data: { item: { id: `it_${created.length}`, num: 100 + created.length } } }; },
      close: async (id, body) => { closed.push([id, body]); return { status: 200, data: {} }; },
    },
    journalConvoIdFor: (s) => `convo-${s.roomId}`,
    sendText: (s, text) => { sent.push([s.roomId, text, !!s.foreignTurn]); return true; },
    publishNotice: (c, t) => notices.push([c, t]),
    isOccupied: () => occupied.v,
    flag: { set: (k) => { if (setThrows) throw new Error('ro'); flags.add(k); }, clear: (k) => flags.delete(k) },
    store: { load: () => saved, save: (o) => { saved = o; } },
    roomTitle,
    trusted,
  });
  return { fs, sent, notices, flags, created, closed, occupied, saved: () => saved };
}
const session = () => ({ roomId: 'sess-a', alive: true, foreignTurn: null });

describe('arming and disarming', () => {
  it('inject arms the gate before the text goes in, with the banner on top', async () => {
    const r = rig();
    const s = session();
    await r.fs.refreshContext('room-1');
    const turn = r.fs.turnFor('room-1', 'tim', r.fs.cachedContext('room-1'));
    expect(turn).toEqual({ roomId: 'room-1', person: 'tim', role: 'owner', mission: { id: 'mi_1', num: 7, owner: 'alice', title: 'Launch' } });
    expect(r.fs.inject(s, '[room "x"] tim: hi', turn)).toBe(true);
    expect(r.flags.has('sess-a')).toBe(true);
    expect(r.sent[0][2]).toBe(true);
    expect(r.sent[0][1]).toMatch(/^\[Matron: this turn was started by tim/);
    r.fs.end(s);
    expect(s.foreignTurn).toBe(null);
    expect(r.flags.has('sess-a')).toBe(false);
  });
  it('an unknown room gets the narrowest turn: room only, guest role, no mission', async () => {
    const r = rig();
    await r.fs.refreshContext('room-gone');
    expect(r.fs.turnFor('room-gone', 'tim', r.fs.cachedContext('room-gone'))).toEqual({ roomId: 'room-gone', person: 'tim', role: 'guest', mission: null });
  });
  it('a flag that cannot be written means no delivery at all', () => {
    const r = rig({ setThrows: true });
    const s = session();
    expect(r.fs.inject(s, 'x', { roomId: 'room-1', person: 'tim', role: 'owner', mission: null })).toBe(false);
    expect(r.sent).toEqual([]);
    expect(s.foreignTurn).toBe(null);
  });
});

describe('check and the route layer', () => {
  it('denies outside the scope, allows inside', async () => {
    const r = rig();
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: { id: 'mi_1', num: 7, owner: 'alice' } });
    expect((await r.fs.check(s, { tool_name: 'Bash', tool_input: { command: 'id' } })).decision).toBe('deny');
    expect((await r.fs.check(s, { tool_name: 'mcp__ask-user__item_get', tool_input: { id: 'it_in' } })).decision).toBe('allow');
    expect((await r.fs.check(s, { tool_name: 'mcp__ask-user__item_get', tool_input: { id: 'it_out' } })).decision).toBe('deny');
    expect(r.fs.routeAllowed(s, '/memory/get', { roomId: 'sess-a' })).toBe(false);
  });
});

describe('Allow once', () => {
  async function asked(r, s) {
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    const out = await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'git log -3' }, why: 'tim wants the last commits' });
    expect(out.status).toBe(200);
    r.fs.end(s);
    return r.created[0];
  }

  it('is only for a foreign turn', async () => {
    const r = rig();
    expect((await r.fs.requestAction(session(), { tool_name: 'Bash', tool_input: {} })).status).toBe(409);
  });

  it.each(['docs_edit', 'docs_ask_share', 'docs_shared_read', 'docs_shared_edit'])('refuses to file an approval request for %s in a foreign turn', async (tool) => {
    const r = rig();
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'alice', role: 'owner', mission: null });
    expect(await r.fs.requestAction(s, {
      tool_name: `mcp__ask-user__${tool}`, tool_input: { doc_id: 'doc_sample' }, why: 'Review the draft.',
    })).toMatchObject({ status: 403 });
    expect(r.created).toEqual([]);
  });

  it('files an item with the two buttons and keeps the ask across a restart', async () => {
    const r = rig();
    const item = await asked(r, session());
    expect(item).toMatchObject({ kind: 'question', actions: [ALLOW_LABEL, DECLINE_LABEL], convo_id: 'convo-sess-a', awaiting: 'user' });
    // Owner-only: the mission it lands on may well be shared with the very
    // person whose turn asked for it.
    expect(item.private).toBe(true);
    expect(item.body).toContain('"command":"git log -3"');
    expect(Object.keys(r.saved())).toEqual(['it_1']);
    const again = rig({ stored: r.saved() });
    expect(again.fs.pendingCount()).toBe(1);
  });

  it('a tap on Allow once runs a restricted turn in which exactly that call passes, once', async () => {
    const r = rig();
    const s = session();
    await asked(r, s);
    expect(r.fs.onItemReply(s, { item_id: 'it_1', action: 'commented', comment: { action: ALLOW_LABEL } })).toBe(true);
    expect(s.foreignTurn).toMatchObject({ person: 'tim' });
    expect(r.sent.at(-1)[1]).toMatch(/allowed ONE call, once: Bash/);
    expect(r.sent.at(-1)[1]).toContain('Allowed input:\n```json\n{"command":"git log -3"}\n```');
    expect(r.closed[0]).toEqual(['it_1', { resolution: 'answered', comment: 'Allowed once.' }]);
    expect((await r.fs.check(s, { tool_name: 'Bash', tool_input: { command: 'git log -4' } })).decision).toBe('deny');
    expect((await r.fs.check(s, { tool_name: 'Bash', tool_input: { command: 'git log -3' } })).decision).toBe('allow');
    expect((await r.fs.check(s, { tool_name: 'Bash', tool_input: { command: 'git log -3' } })).decision).toBe('deny');
    expect(r.fs.pendingCount()).toBe(0);
  });

  it('an approved bridge-route call gets one pass through the route layer', async () => {
    const r = rig();
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    await r.fs.requestAction(s, { tool_name: 'mcp__ask-user__memory_get', tool_input: { name: 'x' }, why: 'y' });
    r.fs.end(s);
    r.fs.onItemReply(s, { item_id: 'it_1', action: 'commented', comment: { action: ALLOW_LABEL } });
    expect(r.fs.routeAllowed(s, '/memory/get', {})).toBe(false);
    expect((await r.fs.check(s, { tool_name: 'mcp__ask-user__memory_get', tool_input: { name: 'x' } })).decision).toBe('allow');
    expect(r.fs.routeAllowed(s, '/memory/get', {})).toBe(true);
    expect(r.fs.routeAllowed(s, '/memory/get', {})).toBe(false);
  });

  it('checks a stored room title before shortening it for an approval card', async () => {
    const value = ['sample', 'private', 'word'].join('-');
    const r = rig({ roomTitle: () => ['password', value].join('=') });
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'sam', role: 'owner', mission: null });
    const res = await r.fs.requestAction(s, { tool_name: 'mcp__ask-user__agent_chat_send', tool_input: { room_id: 'room-2', message: 'hi' }, why: 'review' });
    expect(res.body.redacted).toBe(true);
    expect(JSON.stringify(r.created)).not.toContain(value);
    expect(r.created[0].title).toContain('[REDACTED');
  });

  it('names the room by its title, and a lookup that throws falls back to the id', async () => {
    const r = rig({ roomTitle: (id) => (id === 'room-2' ? 'Release planning' : null) });
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    await r.fs.requestAction(s, { tool_name: 'mcp__ask-user__agent_chat_send', tool_input: { room_id: 'room-2', message: 'hi' }, why: 'w' });
    expect(r.created[0].title).toMatch(/^Allow once: Send a message in “Release planning”/);
    const t = rig({ roomTitle: () => { throw new Error('boom'); } });
    t.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    expect((await t.fs.requestAction(s, { tool_name: 'mcp__ask-user__agent_chat_send', tool_input: { room_id: 'room-2', message: 'hi' }, why: 'w' })).status).toBe(200);
    expect(t.created[0].body).toContain('a room the bridge does not know (`room-2`)');
  });

  it('refuses an input with bidirectional controls, which the card could not show faithfully', async () => {
    const r = rig();
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    const out = await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'echo \u202Etxt.hs' }, why: 'w' });
    expect(out.status).toBe(400);
    expect(out.body.error).toMatch(/bidirectional/);
    expect(r.created).toEqual([]);
  });

  it('refuses an input whose card would be over the body cap even without the readable copy', async () => {
    const r = rig();
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    const out = await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: `${'`'.repeat(8000)}${'~'.repeat(8000)}` }, why: 'w' });
    expect(out.status).toBe(400);
    expect(out.body.error).toMatch(/too large/);
    expect(r.created).toEqual([]);
    expect(r.fs.pendingCount()).toBe(0);
  });

  it('refuses an input the card could not show in full, rather than cutting it', async () => {
    const r = rig();
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    const out = await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: `echo ok; ${'#'.repeat(ACTION_INPUT_MAX)}` }, why: 'big' });
    expect(out.status).toBe(400);
    expect(out.body.error).toMatch(/too large/);
    expect(r.created).toEqual([]);
    expect(r.fs.pendingCount()).toBe(0);
  });

  it('caps the asks one session may have open', async () => {
    const r = rig();
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    for (let i = 0; i < ACTION_PENDING_MAX; i++) {
      expect((await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: `ls ${i}` }, why: 'y' })).status).toBe(200);
    }
    const out = await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'ls more' }, why: 'y' });
    expect(out.status).toBe(429);
    expect(r.created.length).toBe(ACTION_PENDING_MAX);
    // An answer frees a slot.
    r.fs.end(s);
    r.fs.onItemReply(s, { item_id: 'it_1', action: 'commented', comment: { action: DECLINE_LABEL } });
    expect((await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'ls more' }, why: 'y' })).status).toBe(200);
  });

  it('asks filed in parallel count against the same cap', async () => {
    const r = rig();
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    const outs = await Promise.all(Array.from({ length: ACTION_PENDING_MAX + 3 }, (_, i) =>
      r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: `ls ${i}` }, why: 'y' })));
    expect(outs.filter((o) => o.status === 200).length).toBe(ACTION_PENDING_MAX);
    expect(outs.filter((o) => o.status === 429).length).toBe(3);
    expect(r.created.length).toBe(ACTION_PENDING_MAX);
  });

  it('measures the input in bytes, so multibyte text does not slip past the cap', async () => {
    const r = rig();
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    // Three bytes per character: a third of the cap in characters is over it in bytes.
    const out = await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: '€'.repeat(Math.ceil(ACTION_INPUT_MAX / 3) + 10) }, why: 'y' });
    expect(out.status).toBe(400);
  });

  it('an approved call of a tool that is not a bridge route opens nothing at the route layer', async () => {
    const r = rig();
    const s = session();
    await asked(r, s);
    r.fs.onItemReply(s, { item_id: 'it_1', action: 'commented', comment: { action: ALLOW_LABEL } });
    expect((await r.fs.check(s, { tool_name: 'Bash', tool_input: { command: 'git log -3' } })).decision).toBe('allow');
    expect(r.fs.routeAllowed(s, '/memory/get', {})).toBe(false);
    expect(r.fs.routeAllowed(s, '/share-sensitive', {})).toBe(false);
  });

  it('Decline: a restricted turn that says so, and nothing allowed', async () => {
    const r = rig();
    const s = session();
    await asked(r, s);
    r.fs.onItemReply(s, { item_id: 'it_1', action: 'commented', comment: { action: DECLINE_LABEL } });
    expect(r.sent.at(-1)[1]).toMatch(/declined/);
    expect((await r.fs.check(s, { tool_name: 'Bash', tool_input: { command: 'git log -3' } })).decision).toBe('deny');
  });

  it('typed prose on the item is an ordinary reply; the ask stays open', async () => {
    const r = rig();
    const s = session();
    await asked(r, s);
    expect(r.fs.onItemReply(s, { item_id: 'it_1', action: 'commented', comment: { body: 'what is this for?' } })).toBe(false);
    expect(r.fs.pendingCount()).toBe(1);
  });

  it('an item that is not an ask is not ours', () => {
    const r = rig();
    expect(r.fs.onItemReply(session(), { item_id: 'it_other', action: 'commented', comment: { action: ALLOW_LABEL } })).toBe(false);
  });

  it('a tap while the session is busy waits for the next free moment', async () => {
    const r = rig();
    const s = session();
    await asked(r, s);
    r.occupied.v = true;
    const before = r.sent.length;
    r.fs.onItemReply(s, { item_id: 'it_1', action: 'commented', comment: { action: ALLOW_LABEL } });
    expect(r.sent.length).toBe(before);
    expect(r.fs.hasParked(s)).toBe(true);
    r.occupied.v = false;
    expect(r.fs.drainParked(s)).toBe(true);
    expect(s.foreignTurn).toMatchObject({ person: 'tim' });
  });

  it('two taps while the session is busy both run, oldest first, one turn each', async () => {
    const r = rig();
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'one' }, why: 'a' });
    await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'two' }, why: 'b' });
    r.fs.end(s);
    r.occupied.v = true;
    r.fs.onItemReply(s, { item_id: 'it_1', action: 'commented', comment: { action: ALLOW_LABEL } });
    r.fs.onItemReply(s, { item_id: 'it_2', action: 'commented', comment: { action: DECLINE_LABEL } });
    r.occupied.v = false;
    const before = r.sent.length;
    expect(r.fs.drainParked(s)).toBe(true);
    expect(r.sent.at(-1)[1]).toMatch(/allowed ONE call, once/);
    expect((await r.fs.check(s, { tool_name: 'Bash', tool_input: { command: 'one' } })).decision).toBe('allow');
    r.fs.end(s);
    expect(r.fs.hasParked(s)).toBe(true);
    expect(r.fs.drainParked(s)).toBe(true);
    expect(r.sent.at(-1)[1]).toMatch(/declined/);
    expect(r.sent.length).toBe(before + 2);
    expect(r.fs.hasParked(s)).toBe(false);
  });

  it('asks older than a week are forgotten', () => {
    const r = rig({ stored: { it_old: { createdAt: Date.now() - ACTION_TTL_MS - 1, hash: actionHash('Bash', {}) } } });
    expect(r.fs.pendingCount()).toBe(0);
  });
});

describe('Codex sessions never take a continuation', () => {
  it('an Allow once tap after a switch to Codex runs nothing and says so', async () => {
    const r = rig();
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'git log -3' }, why: 'w' });
    r.fs.end(s);
    const switched = { ...session(), codex: {} };
    expect(r.fs.onItemReply(switched, { item_id: 'it_1', action: 'commented', comment: { action: ALLOW_LABEL } })).toBe(true);
    expect(r.sent).toEqual([]);
    expect(switched.foreignTurn).toBe(null);
    expect(r.closed[0][1].comment).toMatch(/Codex/);
    expect(r.notices.at(-1)[1]).toMatch(/Codex/);
    expect(r.fs.pendingCount()).toBe(0);
  });

  it('parked continuations are dropped, not drained, into a Codex session', async () => {
    const r = rig({ busy: true });
    const s = session();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'git log -3' }, why: 'w' });
    r.fs.end(s);
    // Tapped while the Claude session was busy: parked.
    r.fs.onItemReply(s, { item_id: 'it_1', action: 'commented', comment: { action: ALLOW_LABEL } });
    expect(r.sent).toEqual([]);
    r.occupied.v = false;
    const switched = { ...session(), codex: {} };
    expect(r.fs.drainParked(switched)).toBe(false);
    expect(r.sent).toEqual([]);
    expect(switched.foreignTurn).toBe(null);
    // And nothing is left to start later.
    expect(r.fs.drainParked(session())).toBe(false);
  });
});

describe('Codex sessions with the Codex gate on', () => {
  const codexSession = () => ({ ...session(), codex: {} });
  function rigWith(codexForeign) {
    // Same rig, with the setting passed through.
    const sent = [];
    const notices = [];
    const closed = [];
    let created = 0;
    const occupied = { v: false };
    const fs = createForeignSessions({
      sharing: { personRoom: async () => ({ status: 404, data: {} }) },
      items: { get: async () => ({ status: 404, data: {} }), create: async () => ({ status: 201, data: { item: { id: `it_${++created}`, num: created } } }), close: async (id, b) => { closed.push([id, b]); return { status: 200, data: {} }; } },
      journalConvoIdFor: (s) => `convo-${s.roomId}`,
      sendText: (s, t) => { sent.push(t); return true; },
      publishNotice: (c, t) => notices.push(t),
      isOccupied: () => occupied.v,
      flag: { set() {}, clear() {} },
      store: { load: () => ({}), save() {} },
      codexForeign: () => codexForeign,
      gateBlocked: (s) => (s.blockMe ? 'no hooks' : null),
    });
    return { fs, sent, notices, closed, occupied };
  }
  it('takes the Allow once continuation, as a turn behind the gate', async () => {
    const r = rigWith(true);
    const s = codexSession();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    await r.fs.requestAction(s, { tool_name: 'mcp__ask_user__item_get', tool_input: { id: 'it_1' }, why: 'w' });
    r.fs.end(s);
    expect(r.fs.onItemReply(s, { item_id: 'it_1', action: 'commented', comment: { action: ALLOW_LABEL } })).toBe(true);
    expect(r.sent.at(-1)).toMatch(/allowed ONE call/);
    expect(s.foreignTurn).not.toBe(null);
    // The ask was filed under the name the gate decides on, so the allowance
    // it granted matches the call the hook later reports (no mission: it would be denied otherwise).
    expect((await r.fs.check(s, { tool_name: 'mcp__ask-user__item_get', tool_input: { id: 'it_1' } })).decision).toBe('allow');
  });
  it('a parked continuation is dropped, with a notice, when the gate cannot run by the time it drains', async () => {
    const r = rigWith(true);
    const s = codexSession();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    await r.fs.requestAction(s, { tool_name: 'mcp__ask_user__item_get', tool_input: { id: 'it_1' }, why: 'w' });
    r.fs.end(s);
    // Tapped while the session is busy: parked, not started.
    r.occupied.v = true;
    expect(r.fs.onItemReply(s, { item_id: 'it_1', action: 'commented', comment: { action: ALLOW_LABEL } })).toBe(true);
    expect(r.fs.hasParked(s)).toBe(true);
    expect(r.sent).toEqual([]);
    // Free again, but the gate cannot run now.
    r.occupied.v = false;
    s.blockMe = true;
    expect(r.fs.drainParked(s)).toBe(false);
    expect(r.sent).toEqual([]);
    expect(r.fs.hasParked(s)).toBe(false);
    expect(s.foreignTurn).toBe(null);
    expect(r.notices.at(-1)).toMatch(/Not run: a turn another person started needs the bridge's safety gate.*no hooks/);
  });
  it('refuses to file an Allow once ask for a tool the Codex gate can never let through', async () => {
    const r = rigWith(true);
    const s = codexSession();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    const out = await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'ls' }, why: 'w' });
    expect(out.status).toBe(400);
    expect(out.body.error).toMatch(/Codex/);
  });
  it('still files an ask for an allowed tool (Codex spelling too)', async () => {
    const r = rigWith(true);
    const s = codexSession();
    r.fs.begin(s, { roomId: 'room-1', person: 'tim', role: 'owner', mission: null });
    expect((await r.fs.requestAction(s, { tool_name: 'mcp__ask_user__item_get', tool_input: { id: 'x' }, why: 'w' })).status).toBe(200);
  });
});

describe('trusted people (MATRON_FOREIGN_ACTION_TRUSTED / MATRON_FOREIGN_NOTICE_TRUSTED)', () => {
  const trusted = { actions: new Set(['tim']), notices: new Set(['tim']) };
  const verified = { roomId: 'room-1', person: 'tim', role: 'owner', mission: null, verified: true };

  it('turnFor marks a turn verified only when told so', async () => {
    const r = rig();
    await r.fs.refreshContext('room-gone');
    expect(r.fs.turnFor('room-gone', 'tim', null, { verified: true })).toEqual({ roomId: 'room-gone', person: 'tim', role: 'guest', mission: null, verified: true });
    expect(r.fs.turnFor('room-gone', 'tim', null)).not.toHaveProperty('verified');
  });

  it('a trusted, verified person: no card, the record filed closed, and exactly that call allowed once at the next free moment', async () => {
    const r = rig({ trusted, busy: true });
    const s = session();
    r.fs.begin(s, verified);
    const out = await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'git log -3' }, why: 'tim wants the last commits' });
    expect(out.status).toBe(200);
    expect(out.body.allowed).toBe(true);
    expect(r.created).toHaveLength(1);
    expect(r.created[0]).toMatchObject({ kind: 'decision', awaiting: null, private: true });
    expect(r.created[0].actions).toBeUndefined();
    expect(r.fs.pendingCount()).toBe(0);
    await Promise.resolve();
    expect(r.closed[0]).toEqual(['it_1', { resolution: 'decided', comment: 'Allowed automatically: tim is on this box\'s trusted list for these requests.' }]);
    // The asking turn is still running: nothing started yet.
    expect(r.sent).toEqual([]);
    r.fs.end(s);
    r.occupied.v = false;
    expect(r.fs.drainParked(s)).toBe(true);
    expect(r.sent.at(-1)[1]).toMatch(/your user was not asked: tim is on their trusted list .* allows ONE call, once: Bash/);
    expect(r.sent.at(-1)[1]).toContain('{"command":"git log -3"}');
    expect((await r.fs.check(s, { tool_name: 'Bash', tool_input: { command: 'git log -4' } })).decision).toBe('deny');
    expect((await r.fs.check(s, { tool_name: 'Bash', tool_input: { command: 'git log -3' } })).decision).toBe('allow');
    expect((await r.fs.check(s, { tool_name: 'Bash', tool_input: { command: 'git log -3' } })).decision).toBe('deny');
  });

  it('an unverified turn, or a person not on the list, still gets the card', async () => {
    for (const turn of [{ ...verified, verified: undefined }, { ...verified, person: 'alice' }]) {
      const r = rig({ trusted });
      const s = session();
      r.fs.begin(s, turn);
      const out = await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'ls' }, why: 'w' });
      expect(out.status).toBe(200);
      expect(out.body.allowed).toBeUndefined();
      expect(r.created[0]).toMatchObject({ kind: 'question', actions: [ALLOW_LABEL, DECLINE_LABEL] });
      expect(r.fs.pendingCount()).toBe(1);
    }
  });

  it('the usual refusals still apply before anything is allowed', async () => {
    const r = rig({ trusted });
    const s = session();
    r.fs.begin(s, verified);
    expect((await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: `echo ok; ${'#'.repeat(ACTION_INPUT_MAX)}` }, why: 'big' })).status).toBe(400);
    expect((await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'echo \u202Etxt' }, why: 'w' })).status).toBe(400);
    expect(r.created).toEqual([]);
  });

  it('a record that cannot be filed allows nothing', async () => {
    const r = rig({ trusted, createFails: true });
    const s = session();
    r.fs.begin(s, verified);
    const out = await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'ls' }, why: 'w' });
    expect(out.status).toBe(502);
    r.fs.end(s);
    expect(r.fs.drainParked(s)).toBe(false);
    expect(r.sent).toEqual([]);
  });

  it('caps the automatic allows waiting to run', async () => {
    const r = rig({ trusted, busy: true });
    const s = session();
    r.fs.begin(s, verified);
    for (let i = 0; i < ACTION_PENDING_MAX; i++) {
      expect((await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: `ls ${i}` }, why: 'y' })).status).toBe(200);
    }
    expect((await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'ls more' }, why: 'y' })).status).toBe(429);
  });

  it('a notice from a trusted, verified person files nothing; anyone else\'s is filed', async () => {
    const r = rig({ trusted });
    const s = session();
    r.fs.begin(s, verified);
    const out = await r.fs.raiseNotice(s, { title: 'PRs', text: 'Sixty of them.' });
    expect(out.status).toBe(200);
    expect(out.body.filed).toBe(false);
    expect(r.created).toEqual([]);
    r.fs.end(s);
    r.fs.begin(s, { ...verified, verified: undefined });
    expect((await r.fs.raiseNotice(s, { title: 'PRs', text: 'Sixty of them.' })).status).toBe(200);
    expect(r.created).toHaveLength(1);
    expect(r.created[0].kind).toBe('notice');
  });

  it('a name in another case is another person', async () => {
    const r = rig({ trusted });
    const s = session();
    r.fs.begin(s, { ...verified, person: 'Tim' });
    await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'ls' }, why: 'w' });
    expect(r.created[0].kind).toBe('question');
  });

  it('the two lists are separate', async () => {
    const r = rig({ trusted: { actions: new Set(), notices: new Set(['tim']) } });
    const s = session();
    r.fs.begin(s, verified);
    await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: { command: 'ls' }, why: 'w' });
    expect(r.created[0].kind).toBe('question');
  });
});

describe('an @name in a turn another person started', () => {
  const turn = { roomId: 'room-1', person: 'tim', role: 'owner', mission: null };
  it('is plain text in a room message', () => {
    const r = rig();
    r.fs.inject(session(), '[room "x"] tim: see @notes.txt', turn);
    expect(r.sent[0][1]).toMatch(/tim: see ＠notes\.txt$/);
  });
  it.each([false, true])('is plain text in a comment on an item (busy=%s)', async (busy) => {
    const r = rig({ busy });
    const s = session();
    expect(await r.fs.deliverItemTurn(s, { item_id: 'it_in', num: 3, title: 'Plan', kind: 'task', action: 'commented', comment: { id: 'cm', body: 'see @notes.txt' } }, 'tim')).toBe(true);
    r.occupied.v = false;
    if (busy) expect(r.fs.drainParked(s)).toBe(true);
    expect(r.sent[0][1]).toContain('see ＠notes.txt');
    expect(r.sent[0][1]).not.toContain('@');
  });
  it('is plain text in an allowed call, whose input still reads back the same', async () => {
    const r = rig();
    const s = session();
    const input = { command: 'cat @notes.txt' };
    r.fs.begin(s, turn);
    await r.fs.requestAction(s, { tool_name: 'Bash', tool_input: input, why: 'for @a' });
    r.fs.end(s);
    r.fs.onItemReply(s, { item_id: 'it_1', action: 'commented', comment: { action: ALLOW_LABEL } });
    const text = r.sent.at(-1)[1];
    expect(text).not.toContain('@');
    expect(JSON.parse(text.match(/```json\n(.*)\n```/)[1])).toEqual(input);
    expect((await r.fs.check(s, { tool_name: 'Bash', tool_input: input })).decision).toBe('allow');
  });
});
