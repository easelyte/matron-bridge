// A chat stopped on its Fable limit can hold two things at once: a carry-on
// for the reset (maybe the Coordinator's own message) and a switch to Opus
// waiting for its retry. These follow the Coordinator's message through both.
// The real functions are lifted out of index.js and run in a vm context.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  armFromCoordinator, armFromStall, autoResumeDue, carryOnAfterSwitch, carryOnOf, dropResumeSlot, dueResumes,
  AUTO_RESUME_TEXT, BAD_MODEL_RECOVERY_TEXT, FABLE_SWITCH_TEXT,
} from '../lib/auto-resume.js';
import { stallModelFallback } from '../lib/fable-fallback.js';
import {
  authorizeControl, controlNotice, mergeParkedSlot, occupied, planSessionControl, validateControlParams,
  CONTROL_KINDS, JOURNAL_DEVICE_ID, JOURNAL_ONLY_ACTIONS, TURN_STARTING_OPS,
} from '../lib/session-control.js';
import { stallFromAssistantEvent, stallResetsAt } from '../lib/stall-detector.js';
import { resetTime } from '../lib/user-time.js';
import { carryOnCause } from '../lib/turn-cause.js';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function between(from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`not found in index.js: ${from}`);
  return source.slice(start, end);
}
const fn = (sig) => `${between(sig, '\n}\n')}\n}\n`;
const code = [
  fn('async function fireAutoResume('), fn('function runAutoResumeSweep('), fn('function bringAutoResumeForward('),
  fn('function recoverBadModel('),
  between('const FABLE_SWITCH_MAX_RETRIES', '\n// --- Coordinator session control'),
  fn('async function journalControlSession('), fn('function drainDeferredControls('),
  `function onAssistant(session, event) {\n${between('      const stall = stallFromAssistantEvent(event);', '      if (assistantCtxTokens) {\n        session._lastContextTokens')}\n}`,
].join('\n');

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RESET = new Date(NOW + 4 * DAY).toISOString();
const ID = 'co_0123456789abcdef';
const MESSAGE = '[from the Coordinator] finish the PR';
const FROM_COORDINATOR = { bridgeOrigin: true, causes: [{ ...carryOnCause(ID), at: expect.any(Number) }] };
const meters = (fable, resetsAt = RESET) => [
  { id: 'session', percent: 20, resets_at: new Date(NOW + DAY).toISOString() },
  { id: 'week_all', percent: 60, resets_at: RESET },
  { id: 'week_fable', percent: fable, resets_at: resetsAt },
];
const LIMIT = {
  type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429,
  message: { model: '<synthetic>', content: [{ type: 'text', text: "You've reached your Fable limit. Switch to another model." }] },
};
const UNAVAILABLE = {
  type: 'assistant', isApiErrorMessage: true, error: 'model_not_found', apiErrorStatus: 404,
  message: { model: '<synthetic>', content: [{ type: 'text', text: "There's an issue with the selected model" }] },
};

function setup() {
  const session = { agent: 'claude', alive: true, roomId: 'room', currentModel: 'claude-fable-5-2', _autoResume: null };
  const reads = [];
  const sent = [];
  const context = vm.createContext({
    console, Date, AGENT_CODEX: 'codex', DEFAULT_WORKDIR: '/repo',
    armFromCoordinator, armFromStall, autoResumeDue, carryOnAfterSwitch, carryOnOf, dropResumeSlot, dueResumes,
    AUTO_RESUME_TEXT, BAD_MODEL_RECOVERY_TEXT, FABLE_SWITCH_TEXT, stallModelFallback, stallResetsAt,
    stallFromAssistantEvent, contextTokensFromAssistantEvent: () => null, carryOnCause,
    authorizeControl, controlNotice, mergeParkedSlot, planSessionControl, validateControlParams,
    CONTROL_KINDS, JOURNAL_DEVICE_ID, JOURNAL_ONLY_ACTIONS, TURN_STARTING_OPS, controlOccupied: occupied,
    usageLimitsCache: { lines: meters(100) },
    refreshUsageLimitsAfterStall: () => new Promise((resolve) => {
      reads.push((ok, lines) => { if (lines) context.usageLimitsCache.lines = lines; resolve(ok); });
    }),
    sessions: new Map([['room', session]]), loadPersistedSessions: () => ({}), savePersistedSessions() {},
    findSessionByClaudeSessionId: () => session, journalConvoIdFor: () => 'convo', journalResumeConvo: () => null,
    coordinatorLookup: { snapshot: () => ({ known: true, convoId: 'coordinator' }) },
    // An accepted switch lifts the stall and brings the carry-on forward, as the real one does.
    applyModelSwitch: vi.fn((roomId, s) => { s._stall = null; context.bringAutoResumeForward(s); return true; }),
    journalRouteTextToSession: vi.fn(async (s, text, opts) => { sent.push([text, opts]); }),
    outsideWorkRefused: () => false, sessionOccupiedForRoomDelivery: () => false, flushRoomInbox() {},
    canSwitchAgent: () => ({ ok: true }), controlNoticeKind: () => null, boxLabelForControl: () => 'box',
    shouldCompactBefore: () => false, contextWindowForSession: () => null, journalSessionCommandCtx: () => ({ sendReply() {} }),
    resetTime, zoneFor: () => null, persistControlState() {}, journalStatus() {}, postControlNotice() {}, peerField: (t) => t, debug() {},
  });
  vm.runInContext(code, context);
  const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  return {
    context, session, sent,
    stall: (event = LIMIT) => context.onAssistant(session, event),
    // Ends the usage read of stall `i`.
    read: async (i, ok, lines) => { reads[i](ok, lines); await tick(); },
    coordinator: () => context.journalControlSession(
      { convo_id: 'convo', action: 'carry_on', message: 'finish the PR', when: 'after_limit_reset', carry_on_id: ID }, { fromDeviceId: 5 }),
    sweep: async (ms = 0) => { vi.setSystemTime(Date.now() + ms); context.runAutoResumeSweep(); await tick(); },
    switched: () => context.applyModelSwitch.mock.calls.map((c) => c[2]),
  };
}

let h;
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  h = setup();
  return () => vi.useRealTimers();
});

// The switch is refused while the chat is busy, and waits for its retry.
async function refusedSwitch() {
  h.session.busy = true;
  await h.read(0, true, meters(100));
  h.session.busy = false;
  expect(h.session._autoResume.kind).toBe('fable_switch');
}

it('a switch to Opus sends the Coordinator\'s message as the Coordinator\'s', async () => {
  h.stall();
  await h.coordinator();
  await h.read(0, true, meters(100));
  expect(h.switched()).toEqual(['opus']);
  await h.sweep(MINUTE);
  expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
});

it('so does a switch that was refused at first', async () => {
  h.stall();
  await h.coordinator();
  await refusedSwitch();
  await h.sweep(2 * MINUTE);
  expect(h.switched()).toEqual(['opus']);
  await h.sweep(MINUTE);
  expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
});

it('without a Coordinator\'s message the switch sends the bridge\'s own text, from nobody', async () => {
  h.stall();
  await h.read(0, true, meters(100));
  await h.sweep(MINUTE);
  expect(h.sent).toEqual([[FABLE_SWITCH_TEXT, { bridgeOrigin: true, causes: null }]]);
});

describe('a second stall while the switch waits for its retry', () => {
  beforeEach(async () => {
    h.stall();
    await h.coordinator();
    await refusedSwitch();
    h.stall();
  });

  it('keeps the Coordinator\'s message for the switch', async () => {
    await h.read(1, true, meters(100));
    expect(h.switched()).toEqual(['opus']);
    await h.sweep(MINUTE);
    expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
  });

  it('keeps it for the reset when the switch is off', async () => {
    await h.read(1, true, meters(50));
    expect(h.session._autoResume).toMatchObject({ kind: 'usage_limit', text: MESSAGE, source: 'coordinator', carryOnId: ID });
    await h.sweep(5 * DAY);
    expect(h.switched()).toEqual([]);
    expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
  });
});

it('a second stall with no known reset time keeps the message too', async () => {
  h.stall();
  await h.coordinator();
  await refusedSwitch();
  const lines = meters(100).map((l) => ({ ...l, resets_at: undefined }));
  h.context.usageLimitsCache.lines = lines;
  h.stall();
  await h.read(1, true, lines);
  expect(h.switched()).toEqual(['opus']);
  await h.sweep(MINUTE);
  expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
});

describe('a Coordinator\'s message set while the switch waits for its retry', () => {
  beforeEach(async () => {
    h.stall();
    await refusedSwitch();
  });

  it('leaves the retry in place and goes with it', async () => {
    expect((await h.coordinator()).result).toMatchObject({ applied: 'scheduled' });
    await h.sweep(2 * MINUTE);
    expect(h.switched()).toEqual(['opus']);
    await h.sweep(MINUTE);
    expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
  });

  it('does so from a parked slot too', async () => {
    h.session.busy = true;
    h.session._deferredControls = { carry_on: { id: 'x', kind: 'carry_on', params: { action: 'carry_on', message: 'finish the PR', when: 'after_limit_reset', carryOnId: ID } } };
    h.context.drainDeferredControls(h.session);
    await vi.waitFor(() => { expect(h.session._drainingControls).toBe(false); });
    h.session.busy = false;
    await h.sweep(2 * MINUTE);
    await h.sweep(MINUTE);
    expect(h.switched()).toEqual(['opus']);
    expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
  });

  it('waits for the reset when the switch no longer applies', async () => {
    await h.coordinator();
    h.context.usageLimitsCache.lines = meters(50);
    await h.sweep(2 * MINUTE);
    expect(h.sent).toEqual([]);
    expect(h.session._autoResume).toMatchObject({ kind: 'usage_limit', text: MESSAGE, source: 'coordinator', carryOnId: ID });
  });

  it('is sent when a person switches the model first', async () => {
    await h.coordinator();
    h.context.applyModelSwitch('room', h.session, 'sonnet', {});
    await h.sweep(MINUTE);
    expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
    // Past the time the retry was set for: not sent again, no other switch.
    await h.sweep(2 * MINUTE);
    await h.sweep(5 * DAY);
    expect(h.sent).toHaveLength(1);
    expect(h.switched()).toEqual(['sonnet']);
  });
});

describe('the switch to the default model, when the model is unavailable', () => {
  const refused = async () => {
    h.session.busy = true;
    h.stall(UNAVAILABLE);
    await h.read(0, true, meters(100));
    h.session.busy = false;
    expect(h.session._autoResume.kind).toBe('bad_model');
    expect(h.switched()).toEqual([]);
  };
  const sentWithTheSwitch = async () => {
    await h.sweep(2 * MINUTE);
    expect(h.switched()).toEqual(['default']);
    await h.sweep(MINUTE);
    expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
    await h.sweep(5 * DAY);
    expect(h.sent).toHaveLength(1);
  };

  it('keeps its retry when a Coordinator\'s message is set, and sends the message', async () => {
    await refused();
    expect((await h.coordinator()).result).toMatchObject({ applied: 'scheduled' });
    await sentWithTheSwitch();
  });

  it('keeps the message through a second refusal', async () => {
    await refused();
    await h.coordinator();
    h.context.applyModelSwitch.mockReturnValueOnce(false);
    await h.sweep(2 * MINUTE);
    expect(h.sent).toEqual([]);
    h.context.applyModelSwitch.mockClear();
    await sentWithTheSwitch();
  });

  it.each([['at once', false], ['after a retry', true]])('sends a message that was already waiting for the reset: %s', async (_, busy) => {
    h.stall();
    await h.coordinator();
    await h.read(0, false);
    h.session.busy = busy;
    h.stall(UNAVAILABLE);
    await h.read(1, false);
    h.session.busy = false;
    await h.sweep(2 * MINUTE);
    await h.sweep(MINUTE);
    expect(h.switched()).toEqual(['default']);
    expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
  });

  it('leaves the message on the model a person picks first', async () => {
    await refused();
    await h.coordinator();
    h.context.applyModelSwitch('room', h.session, 'sonnet', {});
    await h.sweep(MINUTE);
    await h.sweep(2 * MINUTE);
    await h.sweep(5 * DAY);
    expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
    expect(h.switched()).toEqual(['sonnet']);
  });

  it('leaves the bridge\'s own waiting carry-on on that model too', async () => {
    h.stall();
    await h.read(0, false);
    h.session.busy = true;
    h.stall(UNAVAILABLE);
    await h.read(1, false);
    h.session.busy = false;
    expect(h.session._autoResume).toMatchObject({ kind: 'bad_model', prior: { kind: 'usage_limit', text: AUTO_RESUME_TEXT } });
    h.context.applyModelSwitch('room', h.session, 'sonnet', {});
    await h.sweep(MINUTE);
    await h.sweep(2 * MINUTE);
    await h.sweep(5 * DAY);
    expect(h.sent).toEqual([[AUTO_RESUME_TEXT, { bridgeOrigin: true, causes: null }]]);
    expect(h.switched()).toEqual(['sonnet']);
  });

  it('without a Coordinator\'s message sends the bridge\'s own text, from nobody', async () => {
    await refused();
    await h.sweep(2 * MINUTE);
    await h.sweep(MINUTE);
    expect(h.sent).toEqual([[BAD_MODEL_RECOVERY_TEXT, { bridgeOrigin: true, causes: null }]]);
  });
});

describe('the sweep, while a stall is still being decided on', () => {
  const soon = new Date(NOW + MINUTE).toISOString();
  beforeEach(async () => {
    h.context.usageLimitsCache.lines = meters(100, soon);
    h.stall();
    await h.coordinator();
  });

  it('leaves the slot alone, and sends it at the time the read gives', async () => {
    await h.sweep(5 * MINUTE);
    expect(h.sent).toEqual([]);
    const later = new Date(NOW + 60 * MINUTE).toISOString();
    await h.read(0, true, meters(100, later));
    expect(h.session._autoResume.at).toBe(later);
    await h.sweep(5 * MINUTE);
    expect(h.sent).toEqual([]);
    await h.sweep(60 * MINUTE);
    expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
  });

  it('sends it at the next sweep when the read fails', async () => {
    await h.read(0, false);
    await h.sweep(5 * MINUTE);
    expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
  });

  it('lets only the later of two reads decide on a switch', async () => {
    h.stall();
    await h.read(0, true, meters(100));
    expect(h.switched()).toEqual([]);
    await h.read(1, true, meters(50));
    expect(h.switched()).toEqual([]);
    expect(h.session._autoResume).toMatchObject({ kind: 'usage_limit', text: MESSAGE, source: 'coordinator' });
    h.stall();
    await h.read(2, true, meters(100));
    expect(h.switched()).toEqual(['opus']);
  });

  it('waits for the later of two reads', async () => {
    h.stall();
    await h.read(0, false);
    await h.sweep(5 * MINUTE);
    expect(h.sent).toEqual([]);
    await h.read(1, false);
    await h.sweep();
    expect(h.sent).toEqual([[MESSAGE, FROM_COORDINATOR]]);
  });
});
