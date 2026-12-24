import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  STEER_HOLD_BACKSTOP_MS, applySteerLifecycle, beginSteerHold, buildSteerLine, canSteerClaude, canSteerCodex, queueBlocksSteer,
  claudeSteerEnabled, claudeItemSteerEnabled, steerCauseKinds, endSteerHold, noteSteerWritten, takeUnstartedSteers, resetClaudeSteer, steerOriginFromCauses, steerPendingTurn,
} from '../lib/claude-steer.js';
import { markBridgeOrigin } from '../lib/queue-flush.js';
import { holdEntry, releaseEntry } from '../lib/queue-edit-hold.js';
import { plainCause, tagCauses } from '../lib/turn-cause.js';

function steerable(overrides = {}) {
  return {
    agent: 'claude', alive: true, busy: true, _turnInitSeen: true,
    proc: { stdin: { write: vi.fn(), writable: true } }, queuedMessages: null,
    ...overrides,
  };
}
const ctx = (overrides = {}) => ({ enabled: true, origin: 'user', text: 'also check the tests', ...overrides });

describe('claudeSteerEnabled', () => {
  it('queues in Matron by default and steers only when queueing is turned off', () => {
    expect(claudeSteerEnabled({})).toBe(false);
    expect(claudeSteerEnabled({ MATRON_CLAUDE_QUEUE_IN_MATRON: '' })).toBe(false);
    expect(claudeSteerEnabled({ MATRON_CLAUDE_QUEUE_IN_MATRON: 'no' })).toBe(false);
    for (const v of ['1', 'true', 'on']) {
      expect(claudeSteerEnabled({ MATRON_CLAUDE_QUEUE_IN_MATRON: v })).toBe(false);
    }
    for (const v of ['0', 'false', 'off', 'OFF', ' False ']) {
      expect(claudeSteerEnabled({ MATRON_CLAUDE_QUEUE_IN_MATRON: v })).toBe(true);
    }
  });
});

describe('claudeItemSteerEnabled', () => {
  it('steers item replies by default and queues them only when asked to', () => {
    expect(claudeItemSteerEnabled({})).toBe(true);
    expect(claudeItemSteerEnabled({ MATRON_CLAUDE_QUEUE_ITEM_REPLIES: '' })).toBe(true);
    for (const v of ['0', 'false', 'off', 'no']) {
      expect(claudeItemSteerEnabled({ MATRON_CLAUDE_QUEUE_ITEM_REPLIES: v })).toBe(true);
    }
    for (const v of ['1', 'true', 'on', 'ON', ' True ']) {
      expect(claudeItemSteerEnabled({ MATRON_CLAUDE_QUEUE_ITEM_REPLIES: v })).toBe(false);
    }
  });
  it('does not depend on the typed-message switch', () => {
    expect(claudeItemSteerEnabled({ MATRON_CLAUDE_QUEUE_IN_MATRON: '1' })).toBe(true);
    expect(claudeItemSteerEnabled({ MATRON_CLAUDE_QUEUE_IN_MATRON: '0', MATRON_CLAUDE_QUEUE_ITEM_REPLIES: '1' })).toBe(false);
  });
});

describe('steerOriginFromCauses', () => {
  const entry = (...kinds) => Object.assign([{ type: 'text', text: 'x' }], { cause: kinds.map(kind => ({ kind })) });
  it('is user only when every entry carries only user message, item reply or item tap causes', () => {
    expect(steerOriginFromCauses([entry('user_message')])).toBe('user');
    expect(steerOriginFromCauses([entry('user_message'), entry('item_reply')])).toBe('user');
    expect(steerOriginFromCauses([entry('item_tap')])).toBe('user');
    expect(steerOriginFromCauses([entry('item_reply', 'item_tap')])).toBe('user');
  });
  it('limits the kinds to the switches that are on', () => {
    const items = steerCauseKinds({ items: true });
    expect(steerOriginFromCauses([entry('item_reply')], items)).toBe('user');
    expect(steerOriginFromCauses([entry('item_tap')], items)).toBe('user');
    expect(steerOriginFromCauses([entry('user_message')], items)).toBeNull();
    expect(steerOriginFromCauses([entry('item_reply'), entry('user_message')], items)).toBeNull();
    const chat = steerCauseKinds({ chat: true });
    expect(steerOriginFromCauses([entry('user_message')], chat)).toBe('user');
    expect(steerOriginFromCauses([entry('item_tap')], chat)).toBeNull();
    expect(steerOriginFromCauses([entry('item_tap')], steerCauseKinds())).toBeNull();
    // An unknown kind never steers, whatever set is passed.
    expect(steerOriginFromCauses([entry('reminder')], new Set(['reminder']))).toBeNull();
  });
  it('is null for reminders, carry-ons, mixed or cause-less entries', () => {
    expect(steerOriginFromCauses([entry('reminder')])).toBeNull();
    expect(steerOriginFromCauses([entry('carry_on')])).toBeNull();
    expect(steerOriginFromCauses([entry('user_message'), entry('room_message')])).toBeNull();
    expect(steerOriginFromCauses([entry('user_message', 'other')])).toBeNull();
    expect(steerOriginFromCauses([[{ type: 'text', text: 'x' }]])).toBeNull();
    expect(steerOriginFromCauses([])).toBeNull();
  });
});

describe('queueBlocksSteer', () => {
  const typed = (text) => [{ type: 'text', text }];
  const bridge = (text) => markBridgeOrigin([{ type: 'text', text }]);

  it('lets a reply overtake entries the bridge wrote', () => {
    expect(queueBlocksSteer({ queuedMessages: [bridge('reminder'), bridge('room update')] })).toBe(false);
    expect(canSteerClaude(steerable({ queuedMessages: [bridge('reminder')] }), ctx())).toEqual({ ok: true });
  });

  it("never overtakes the user's own waiting message, alone or among bridge entries", () => {
    expect(queueBlocksSteer({ queuedMessages: [typed('earlier')] })).toBe(true);
    expect(queueBlocksSteer({ queuedMessages: [bridge('reminder'), typed('earlier')] })).toBe(true);
  });

  it('never overtakes a waiting /compact, even one the bridge queued', () => {
    expect(queueBlocksSteer({ queuedMessages: [bridge('/compact')] })).toBe(true);
  });

  it('lets typed text pass typed text only where that kind steers', () => {
    const mine = tagCauses(typed('earlier'), plainCause('user_message'));
    const reply = tagCauses(typed('a reply'), plainCause('item_reply'));
    expect(queueBlocksSteer({ queuedMessages: [bridge('reminder'), mine] }, null, { passQueuedText: true })).toBe(false);
    expect(queueBlocksSteer({ queuedMessages: [bridge('reminder'), mine] })).toBe(true);
    expect(queueBlocksSteer({ queuedMessages: [mine, reply] }, null, { passQueuedText: true })).toBe(true);
  });

  it('never passes a message open for editing, even typed text behind a reminder', () => {
    const mine = tagCauses(typed('earlier'), plainCause('user_message'));
    const queuedMessages = [bridge('reminder'), mine];
    holdEntry(mine);
    expect(queueBlocksSteer({ queuedMessages }, null, { passQueuedText: true })).toBe(true);
    releaseEntry(mine);
    expect(queueBlocksSteer({ queuedMessages }, null, { passQueuedText: true })).toBe(false);
  });

  it('is false for an empty queue and for the batch being flushed', () => {
    const queue = [typed('now')];
    expect(queueBlocksSteer({ queuedMessages: null })).toBe(false);
    expect(queueBlocksSteer({ queuedMessages: [] })).toBe(false);
    expect(queueBlocksSteer({ queuedMessages: queue }, queue)).toBe(false);
  });
});

describe('canSteerClaude', () => {
  const queuedText = (text, kind = 'user_message') => tagCauses([{ type: 'text', text }], plainCause(kind));

  it('accepts plain user text into a running, initialised print-mode turn', () => {
    expect(canSteerClaude(steerable(), ctx())).toEqual({ ok: true });
  });

  it.each([
    ['a subagent outcome', [plainCause('spawn_outcome')]],
    ['a reminder', [plainCause('reminder')]],
    ['an agent room message', [plainCause('room_message')]],
    ['another bridge event', [plainCause('other')]],
    ['an event without a recorded cause', null],
  ])('accepts user text into a turn started by %s', (_label, causes) => {
    const session = steerable({ currentTurn: { causes } });
    expect(canSteerClaude(session, ctx())).toEqual({ ok: true });
  });

  it('refuses a room turn started by another person', () => {
    const session = steerable({
      currentTurn: { causes: [plainCause('room_message')] },
      foreignTurn: { person: 'peer' },
      queuedMessages: [queuedText('earlier')],
    });
    expect(canSteerClaude(session, ctx())).toEqual({ ok: false, reason: 'foreign-turn' });
  });

  it('accepts user text past a queue of only the user’s own plain text', () => {
    const queuedMessages = [queuedText('first'), queuedText('second')];
    expect(canSteerClaude(steerable({ queuedMessages }), ctx())).toEqual({ ok: true });
  });

  it.each([
    ['an injected turn', queuedText('reminder', 'reminder')],
    ['a room message', queuedText('room message', 'room_message')],
    ['a tracker reply', queuedText('reply', 'item_reply')],
    ['a tracker tap', queuedText('answer', 'item_tap')],
    ['a bridge-queued /compact', markBridgeOrigin(queuedText('/compact'))],
    ['an attachment', tagCauses([{ type: 'image' }], plainCause('user_message'))],
    ['a command', queuedText('/compact')],
    ['a magic word', queuedText('send')],
  ])('refuses a mixed queue containing %s', (_label, entry) => {
    const queuedMessages = [queuedText('earlier'), entry];
    expect(canSteerClaude(steerable({ queuedMessages }), ctx()).reason).toBe('queue-not-empty');
  });

  it('accepts user text past a queue holding the user’s own media or bridge-origin media, but not command media', () => {
    const media = (text, extra = {}) => Object.assign(tagCauses([{ type: 'text', text }, { type: 'image' }], plainCause('user_message')), { queuedMedia: true }, extra);
    expect(canSteerClaude(steerable({ queuedMessages: [media('look'), media('')] }), ctx())).toEqual({ ok: true });
    expect(canSteerClaude(steerable({ queuedMessages: [markBridgeOrigin(media('x'))] }), ctx())).toEqual({ ok: true });
    expect(canSteerClaude(steerable({ queuedMessages: [media('/compact')] }), ctx()).reason).toBe('queue-not-empty');
  });

  it('allows an empty caption only for media', () => {
    expect(canSteerClaude(steerable(), ctx({ text: '', media: true }))).toEqual({ ok: true });
    expect(canSteerClaude(steerable(), ctx({ text: '' })).reason).toBe('empty');
    expect(canSteerClaude(steerable(), ctx({ text: '/x', media: true })).reason).toBe('command');
  });

  it('accepts the session queue itself as the batch being flushed', () => {
    const queue = [[{ type: 'text', text: 'now' }]];
    expect(canSteerClaude(steerable({ queuedMessages: queue }), ctx({ batch: queue }))).toEqual({ ok: true });
  });

  const cases = [
    ['disabled', s => s, { enabled: false }],
    ['not-user-text', s => s, { origin: 'reminder' }],
    ['not-user-text', s => s, { origin: undefined }],
    ['codex', s => { s.agent = 'codex'; }, {}],
    ['codex', s => { s.codex = { transport: 'app-server' }; }, {}],
    ['interactive', s => { s.iv = { alive: true }; }, {}],
    ['idle', s => { s.busy = false; }, {}],
    ['no-process', s => { s.alive = false; }, {}],
    ['no-process', s => { s.proc = null; }, {}],
    ['no-process', s => { s.proc.stdin.destroyed = true; }, {}],
    ['no-process', s => { s.proc.stdin.writable = false; }, {}],
    ['no-process', s => { s._autoStopped = true; }, {}],
    ['input-held', s => s, { inputHeld: true }],
    ['pre-init', s => { s._turnInitSeen = false; }, {}],
    ['pre-init', s => { delete s._turnInitSeen; }, {}],
    ['interrupt-pending', s => { s.pendingInterrupt = { cancel() {} }; }, {}],
    ['compact-running', s => { s._operatorCompactPending = true; }, {}],
    ['deferred-command', s => { s._deferredCommandText = '!restart'; }, {}],
    ['deferred-control', s => { s._deferredControls = { turn: { id: 'x' } }; }, {}],
    ['restart-pending', s => { s._selfRestartPending = true; }, {}],
    ['foreign-turn', s => { s.foreignTurn = { person: 'someone' }; }, {}],
    ['awaiting-answer', s => { s.waitingForAnswer = true; }, {}],
    ['awaiting-answer', s => { s.pendingQuestions = [{ question: 'q' }]; }, {}],
    ['awaiting-answer', s => { s.pendingPlan = 'plan'; }, {}],
    ['queue-not-empty', s => { s.queuedMessages = [[{ type: 'text', text: 'earlier' }]]; }, {}],
    ['queue-not-empty', s => { s.queuedMessages = [[{ type: 'text', text: '/compact' }]]; }, {}],
    ['queue-not-empty', s => { s.queuedMessages = [[{ type: 'text', text: 'later' }]]; }, { batch: [[{ type: 'text', text: 'this one' }]] }],
    ['empty', s => s, { text: '   ' }],
    ['command', s => s, { text: '/compact' }],
    ['command', s => s, { text: '//literal' }],
    ['command', s => s, { text: '!esc' }],
    ['magic-word', s => s, { text: 'send' }],
    ['magic-word', s => s, { text: 'Cancel' }],
    ['magic-word', s => s, { text: 'interrupt' }],
  ];
  it.each(cases)('refuses with %s', (reason, mutate, ctxOverrides) => {
    const session = steerable();
    mutate(session);
    expect(canSteerClaude(session, ctx(ctxOverrides))).toEqual({ ok: false, reason });
  });

  it('treats an empty parked-controls object as nothing parked', () => {
    expect(canSteerClaude(steerable({ _deferredControls: {} }), ctx())).toEqual({ ok: true });
  });
});

describe('buildSteerLine', () => {
  it('writes the normal user message plus the lifecycle fields', () => {
    const line = buildSteerLine([{ type: 'text', text: 'hi' }], 'u-1');
    expect(line.endsWith('\n')).toBe(true);
    expect(JSON.parse(line)).toEqual({
      type: 'user', uuid: 'u-1', session_id: '', parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    });
  });
});

describe('lifecycle bookkeeping', () => {
  afterEach(() => vi.useRealTimers());

  it('tracks state per uuid, never backwards, and deletes on completed', () => {
    const s = {};
    noteSteerWritten(s, 'a', 1);
    expect(steerPendingTurn(s)).toBe(true);
    expect(applySteerLifecycle(s, { type: 'command_lifecycle', command_uuid: 'a', state: 'queued' })).toBe(true);
    expect(s._steered.get('a').state).toBe('queued');
    expect(steerPendingTurn(s)).toBe(true);
    applySteerLifecycle(s, { type: 'command_lifecycle', command_uuid: 'a', state: 'started' });
    applySteerLifecycle(s, { type: 'command_lifecycle', command_uuid: 'a', state: 'queued' });
    expect(s._steered.get('a').state).toBe('started');
    expect(steerPendingTurn(s)).toBe(false);
    applySteerLifecycle(s, { type: 'command_lifecycle', command_uuid: 'a', state: 'completed' });
    expect(s._steered.has('a')).toBe(false);
  });

  it('ignores unknown uuids and non-lifecycle events', () => {
    const s = {};
    noteSteerWritten(s, 'a');
    expect(applySteerLifecycle(s, { type: 'command_lifecycle', command_uuid: 'other', state: 'started' })).toBe(true);
    expect(s._steered.get('a').state).toBe('written');
    expect(applySteerLifecycle({}, { type: 'command_lifecycle', command_uuid: 'x', state: 'queued' })).toBe(true);
    expect(applySteerLifecycle(s, { type: 'assistant' })).toBe(false);
  });

  it('a started event ends an armed hold before the backstop', () => {
    vi.useFakeTimers();
    const s = {};
    noteSteerWritten(s, 'a');
    const onBackstop = vi.fn();
    beginSteerHold(s, { onBackstop });
    applySteerLifecycle(s, { type: 'command_lifecycle', command_uuid: 'a', state: 'started' });
    expect(s._steerHold).toBeNull();
    vi.advanceTimersByTime(STEER_HOLD_BACKSTOP_MS * 2);
    expect(onBackstop).not.toHaveBeenCalled();
  });

  it('the backstop drops unstarted entries and then calls back', () => {
    vi.useFakeTimers();
    const s = {};
    noteSteerWritten(s, 'a');
    noteSteerWritten(s, 'b');
    s._steered.get('b').state = 'started';
    const onBackstop = vi.fn(() => {
      expect(steerPendingTurn(s)).toBe(false);
    });
    beginSteerHold(s, { onBackstop });
    vi.advanceTimersByTime(STEER_HOLD_BACKSTOP_MS - 1);
    expect(onBackstop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onBackstop).toHaveBeenCalledTimes(1);
    expect(s._steered.has('a')).toBe(false);
    expect(s._steered.has('b')).toBe(true);
    expect(s._steerHold).toBeNull();
  });

  it('endSteerHold and resetClaudeSteer cancel the timer', () => {
    vi.useFakeTimers();
    const s = {};
    const onBackstop = vi.fn();
    beginSteerHold(s, { onBackstop });
    endSteerHold(s);
    beginSteerHold(s, { onBackstop });
    noteSteerWritten(s, 'a');
    resetClaudeSteer(s);
    expect(s._steered).toBeNull();
    expect(s._steerHold).toBeNull();
    vi.advanceTimersByTime(STEER_HOLD_BACKSTOP_MS * 2);
    expect(onBackstop).not.toHaveBeenCalled();
  });

  it('takeUnstartedSteers keeps started entries', () => {
    const s = {};
    noteSteerWritten(s, 'a');
    noteSteerWritten(s, 'b');
    s._steered.get('b').state = 'started';
    takeUnstartedSteers(s);
    expect([...s._steered.keys()]).toEqual(['b']);
  });
});

describe('canSteerCodex', () => {
  const base = () => ({
    agent: 'codex', alive: true, busy: true, queuedMessages: null,
    codex: { transport: 'app-server', alive: true, busy: true, turnId: 't1', operation: { kind: 'turn' }, guestActive: false },
  });
  const ctx = { enabled: true, origin: 'user', text: 'hello' };

  it('allows the user\'s text into a running app-server turn', () => {
    expect(canSteerCodex(base(), ctx)).toEqual({ ok: true });
    expect(canSteerCodex(base(), { ...ctx, text: '', media: true })).toEqual({ ok: true });
  });

  it('may overtake entries the bridge wrote, but not a user message behind them', () => {
    const reminder = markBridgeOrigin([{ type: 'text', text: 'reminder' }]);
    const typed = tagCauses([{ type: 'text', text: 'earlier' }], plainCause('user_message'));
    expect(canSteerCodex({ ...base(), queuedMessages: [reminder] }, ctx)).toEqual({ ok: true });
    expect(canSteerCodex({ ...base(), queuedMessages: [reminder, typed] }, ctx)).toEqual({ ok: false, reason: 'queue-not-empty' });
  });

  it.each([
    ['disabled', (s) => s, { enabled: false }],
    ['not-user-text', (s) => s, { origin: null }],
    ['not-codex', (s) => { s.agent = 'claude'; return s; }, {}],
    ['codex-exec', (s) => { s.codex.transport = 'exec'; return s; }, {}],
    ['idle', (s) => { s.busy = false; return s; }, {}],
    ['no-process', (s) => { s.codex.alive = false; return s; }, {}],
    ['pre-turn', (s) => { s.codex.turnId = null; return s; }, {}],
    ['not-a-turn', (s) => { s.codex.operation = { kind: 'compact' }; return s; }, {}],
    ['guest-turn', (s) => { s.codex.guestActive = true; return s; }, {}],
    ['steer-pending', (s) => { s._codexSteerPending = { queued: [] }; return s; }, {}],
    ['steer-uncertain', (s) => { s._codexUncertainSteer = true; return s; }, {}],
    ['account-flow', (s) => { s._codexLoginId = 'login'; return s; }, {}],
    ['account-flow', (s) => { s._codexAccountCommandPending = true; return s; }, {}],
    ['interrupt-pending', (s) => { s.codex.operation.cancelled = true; return s; }, {}],
    ['deferred-command', (s) => { s._deferredCommandText = '!restart'; return s; }, {}],
    ['awaiting-answer', (s) => { s.codexPrompts = { active: { kind: 'question' } }; return s; }, {}],
    ['queue-not-empty', (s) => { s.queuedMessages = [[{ type: 'text', text: 'x' }]]; return s; }, {}],
    ['command', (s) => s, { text: '/compact' }],
    ['empty', (s) => s, { text: '  ' }],
  ])('refuses %s', (reason, mutate, extra) => {
    expect(canSteerCodex(mutate(base()), { ...ctx, ...extra })).toEqual({ ok: false, reason });
  });
});
