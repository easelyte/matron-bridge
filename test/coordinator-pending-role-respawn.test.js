// A chat made the Coordinator while it is occupied but not busy (a pending
// question, an open prompt, the resume hold, a menu answer going in) cannot
// be respawned on the spot: that would kill the question or the answer. The
// role is held pending and the Coordinator's turn waits in the queue. These
// follow that turn out: the session is respawned into the role once, when it
// is free, before the turn is typed, and never under a running turn.
// The real functions are lifted out of index.js and run in a vm context.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decideCoordinatorEvent, planCoordinatorTransition } from '../lib/coordinator.js';
import { compactBatchSize } from '../lib/compact-priority.js';
import { createJournalMediaRouter } from '../lib/journal-media.js';
import { withoutMentions } from '../lib/peer-text.js';
import { bridgeCause } from '../lib/turn-cause.js';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function between(from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`not found in index.js: ${from}`);
  return source.slice(start, end);
}
const fn = (sig) => `${between(sig, '\n}\n')}\n}\n`;
// Lifted when present, so the tests fail on what happens, not on a missing name.
const optional = (sig) => (source.includes(sig) ? fn(sig) : '');
const code = [
  fn('async function journalOnCoordinator('), fn('async function deliverCoordinatorTurn('),
  fn('function flushPendingSessionQueue('), fn('function sessionOccupiedForRoomDelivery('),
  fn('function flushQueue('), fn('function restoreQueuedBatch('), fn('function queueEditHoldReleased('),
  optional('function flushAfterMediaIdle('),
  between('const MENU_CLOSE_LOOK_MS', '\n// What arrived while'), fn('function flushWhenMenuCloses('),
  optional('function applyPendingCoordinatorRole('), optional('function coordinatorSwitchLine('),
  optional('function coordinatorRoleRespawnDue('),
].join('\n');

const CONVO = 'convo-a';
const ROOM = 'room-a';
const TURN = 'You are now the Coordinator.';

let ctx;
let log;
let first;
let mediaInFlight;
let refuseRespawn;
let timers;
let screenIdle;
const nextTick = () => new Promise((resolve) => setImmediate(resolve));

function makeSession(extra = {}) {
  return {
    agent: 'claude', alive: true, roomId: ROOM, claudeSessionId: CONVO, workdir: '/work',
    coordinator: false, busy: false, currentTurn: null, queuedMessages: null, queueNotifications: [],
    ...extra,
  };
}

function setup(sessionExtra) {
  log = [];
  mediaInFlight = false;
  refuseRespawn = false;
  timers = [];
  screenIdle = false;
  first = makeSession(sessionExtra);
  const sessions = new Map([[ROOM, first]]);
  let role = { convoId: null };
  ctx = vm.createContext({
    console: { warn() {}, log() {} },
    sessions,
    shuttingDown: false,
    decideCoordinatorEvent, planCoordinatorTransition, compactBatchSize, bridgeCause, withoutMentions,
    coordinatorLookup: {
      apply: (convoId, r) => { role = { convoId: r === 'assigned' ? convoId : null }; },
      refresh: async () => ({ fetched: true, known: true, convoId: role.convoId }),
    },
    memoryLookup: { refresh: async () => {} },
    findSessionByClaudeSessionId: (id) => [...sessions.values()].find((s) => s.claudeSessionId === id) || null,
    persistCoordinatorModelForSleepingConvo: () => {},
    journalSessionCommandCtx: () => ({ sendReply: (text) => log.push(['reply', text]) }),
    getPersistedSession: () => ({ model: 'opus[1m]', modelExplicit: true }),
    persistSession: () => {},
    applyModelSwitch: () => {},
    mediaGateActive: () => (typeof mediaInFlight === 'function' ? mediaInFlight() : mediaInFlight),
    setImmediate: (run) => setImmediate(run),
    setTimeout: (run) => { timers.push(run); },
    isIdleReadyScreen: () => screenIdle,
    Promise,
    maybeFlushRoomDelivery: () => {},
    journalConvoIdFor: (session) => session.claudeSessionId,
    journalPublishNotice: () => {},
    finalizeSentQueue: () => {},
    AGENT_CODEX: 'codex',
    ownTurnMustWait: () => false,
    hasQueuedCompact: () => false,
    effortFlowHoldsInput: () => false,
    signInDialogHoldsInput: () => false,
    sendKindNotice: (session, kind, text) => { log.push(['notice', text]); return true; },
    // What recreateSession does that matters here: a new session object that
    // reads the role from the cache, with the queue carried across.
    recreateSession: (roomId) => {
      const old = sessions.get(roomId);
      if (!old || refuseRespawn) return null;
      old.alive = false;
      const next = makeSession({
        coordinator: role.convoId === old.claudeSessionId,
        queuedMessages: old.queuedMessages,
        queueNotifications: old.queueNotifications,
      });
      sessions.set(roomId, next);
      log.push(['respawn', next.coordinator ? 'coordinator' : 'ordinary']);
      ctx.flushPendingSessionQueue(next);
      return next;
    },
    coordinatorTurnText: () => TURN,
    trackerLinksNow: (x) => x,
    COORDINATOR_BLOCK: '',
    memoryBlockNow: () => '',
    noticesBlockNow: () => '',
    journalQueueMedia: async (session, { blocks }) => {
      session.queuedMessages = [...(session.queuedMessages || []), blocks];
    },
    sendTextToSession: (session, text) => { log.push(['typed', session === first ? 'old' : 'new', text]); return true; },
    accountLock: { isLocked: () => false },
    snapshotQueuedReleaseBatch: () => ({}),
    queueFlushNotice: () => ({ plain: '' }),
    batchDeferralReason: () => null,
    formatQueueSummary: () => '',
    noticeOptions: () => ({}),
    // Typing the batch starts a turn.
    dispatchMergedFlush: (session, queued) => {
      for (const blocks of queued) log.push(['typed', session === first ? 'old' : 'new', blocks[0].text]);
      session.busy = true;
      session.currentTurn = {};
      return true;
    },
  });
  vm.runInContext(code, ctx);
  return { sessions };
}

const assign = () => ctx.journalOnCoordinator(CONVO, { role: 'assigned' });
const flush = (session) => ctx.flushPendingSessionQueue(session);
const respawns = () => log.filter(([what]) => what === 'respawn');
const typed = () => log.filter(([what]) => what === 'typed');

describe('a role that arrives under a pending question', () => {
  beforeEach(() => setup({ waitingForAnswer: true }));

  it('respawns nothing while the question waits: the role is pending and the turn is queued', async () => {
    await assign();
    expect(first._coordinatorPending).toBe('assigned');
    expect(first.queuedMessages).toHaveLength(1);
    flush(first);
    expect(respawns()).toEqual([]);
    expect(first.alive).toBe(true);
    expect(first.waitingForAnswer).toBe(true);
  });

  it('never respawns under the turn the answer starts', async () => {
    await assign();
    first.waitingForAnswer = false;
    first.busy = true;
    first.currentTurn = {};
    flush(first);
    expect(respawns()).toEqual([]);
    // A turn with busy cleared (one the harness started) is still a turn.
    first.busy = false;
    flush(first);
    expect(respawns()).toEqual([]);
    expect(first.alive).toBe(true);
  });

  it('respawns once when that turn has ended, before the turn is typed, and types it into the new session', async () => {
    const { sessions } = setup({ waitingForAnswer: true });
    await assign();
    first.waitingForAnswer = false;
    first.busy = false;
    first.currentTurn = null;
    expect(flush(first)).toBe(true);
    expect(log.filter(([what]) => what === 'respawn' || what === 'typed')).toEqual([
      ['respawn', 'coordinator'],
      ['typed', 'new', TURN],
    ]);
    const next = sessions.get(ROOM);
    expect(next).not.toBe(first);
    expect(next.coordinator).toBe(true);
    // The replacement has no role pending: its own turn end respawns nothing.
    next.busy = false;
    next.currentTurn = null;
    next.queuedMessages = [[{ type: 'text', text: 'a later message' }]];
    flush(next);
    expect(respawns()).toHaveLength(1);
    expect(typed().at(-1)).toEqual(['typed', 'new', 'a later message']);
  });

  it('says why the session restarts', async () => {
    await assign();
    first.waitingForAnswer = false;
    flush(first);
    expect(log.find(([what]) => what === 'notice')?.[1]).toMatch(/now the Coordinator/);
  });
});

describe.each([
  ['an open interactive prompt', 'pendingInteractivePrompt', { id: 'p1' }],
  ['a prompt the bridge could not classify', 'pendingUnclassifiedPrompt', true],
  ['the resume hold', '_awaitingInputReady', true],
  ['a menu answer going in', '_pendingPromptAnswerDelivery', { id: 'a1' }],
])('a role that arrives under %s', (_name, flag, value) => {
  it('respawns nothing while it lasts', async () => {
    setup({ [flag]: value });
    await assign();
    expect(first._coordinatorPending).toBe('assigned');
    expect(first.queuedMessages).toHaveLength(1);
    flush(first);
    expect(respawns()).toEqual([]);
    expect(first.alive).toBe(true);
  });

  it('respawns once when it is over, before the turn goes out', async () => {
    setup({ [flag]: value });
    await assign();
    first[flag] = null;
    expect(flush(first)).toBe(true);
    expect(log.filter(([what]) => what === 'respawn' || what === 'typed')).toEqual([
      ['respawn', 'coordinator'],
      ['typed', 'new', TURN],
    ]);
  });
});

describe('when the pending role should not respawn', () => {
  it('leaves a session with a parked command alone: that command is what respawns it', async () => {
    setup({ waitingForAnswer: true });
    await assign();
    first.waitingForAnswer = false;
    first._deferredCommandText = '!effort high';
    flush(first);
    expect(respawns()).toEqual([]);
  });

  it('does not respawn for a role taken away again before it applied', async () => {
    setup({ waitingForAnswer: true });
    await assign();
    await ctx.journalOnCoordinator(CONVO, { role: 'released' });
    expect(first._coordinatorPending).toBe('released');
    first.waitingForAnswer = false;
    flush(first);
    expect(respawns()).toEqual([]);
    expect(first._coordinatorPending).toBeFalsy();
    expect(first.alive).toBe(true);
  });

  it('a session with no role pending just flushes its queue', () => {
    setup();
    first.queuedMessages = [[{ type: 'text', text: 'hello' }]];
    expect(flush(first)).toBe(true);
    expect(respawns()).toEqual([]);
    expect(typed()).toEqual([['typed', 'old', 'hello']]);
  });
});

// A Send now on a queued card, and the "send now" word, detach the batch and
// hand it straight to flushQueue.
describe('a queued turn sent with Send now', () => {
  const sendNow = (session) => {
    const queued = session.queuedMessages;
    session.queuedMessages = null;
    return ctx.flushQueue(session, queued, { convoId: CONVO, entries: [] });
  };

  it('is not typed into the session that still has the old role: the batch goes back and the respawn comes first', async () => {
    const { sessions } = setup({ waitingForAnswer: true });
    await assign();
    first.waitingForAnswer = false;
    expect(sendNow(first)).toBe('deferred');
    expect(typed()).toEqual([]);
    expect(first.queuedMessages).toHaveLength(1);
    await nextTick();
    expect(log.filter(([what]) => what === 'respawn' || what === 'typed')).toEqual([
      ['respawn', 'coordinator'],
      ['typed', 'new', TURN],
    ]);
    expect(sessions.get(ROOM).coordinator).toBe(true);
  });

  it('goes out as before while the question still waits, with no respawn under it', async () => {
    setup({ waitingForAnswer: true });
    await assign();
    expect(sendNow(first)).toBe(true);
    await nextTick();
    expect(respawns()).toEqual([]);
  });

  it('goes out as before when no role is pending', async () => {
    setup();
    first.queuedMessages = [[{ type: 'text', text: 'hello' }]];
    expect(sendNow(first)).toBe(true);
    await nextTick();
    expect(log).toEqual([['typed', 'old', 'hello']]);
  });
});

describe('a role that arrives while only an attachment is in flight', () => {
  it('queues the turn instead of typing it into the old session', async () => {
    setup();
    mediaInFlight = true;
    await assign();
    expect(first._coordinatorPending).toBe('assigned');
    expect(typed()).toEqual([]);
    expect(respawns()).toEqual([]);
    expect(first.queuedMessages).toHaveLength(1);
  });

  it('respawns at the end of the turn the attachment starts', async () => {
    setup();
    mediaInFlight = true;
    await assign();
    mediaInFlight = false;
    // The turn has run and ended; its end flushes the queue.
    expect(flush(first)).toBe(true);
    expect(respawns()).toHaveLength(1);
    expect(typed().at(-1)).toEqual(['typed', 'new', TURN]);
  });
});

describe('a respawn the bridge refuses', () => {
  it('is asked for once: the turn then goes to the session as it is', async () => {
    setup({ waitingForAnswer: true });
    await assign();
    first.waitingForAnswer = false;
    refuseRespawn = true;
    expect(flush(first)).toBe(true);
    await nextTick();
    expect(typed()).toEqual([['typed', 'old', TURN]]);
    expect(first.alive).toBe(true);
  });
});

// A menu the user opened with a slash command ends no turn. The watch on its
// closing is the only seam that can flush the queue.
describe('a role that arrives while a menu answer is going in', () => {
  const runTimers = () => { for (const run of timers.splice(0)) run(); };

  it('respawns once the menu has closed, not before, and types the turn into the new session', async () => {
    const listeners = new Set();
    const iv = { on: (_name, f) => listeners.add(f), off: (_name, f) => listeners.delete(f) };
    setup({ iv, _pendingPromptAnswerDelivery: { id: 'a1' } });
    await assign();
    expect(first._coordinatorPending).toBe('assigned');
    // The answer is in; the menu is still on screen.
    first._pendingPromptAnswerDelivery = null;
    ctx.flushWhenMenuCloses(first);
    runTimers();
    expect(respawns()).toEqual([]);
    expect(typed()).toEqual([]);
    // Claude draws its idle screen: the menu has closed.
    screenIdle = true;
    runTimers();
    expect(log.filter(([what]) => what === 'respawn' || what === 'typed')).toEqual([
      ['respawn', 'coordinator'],
      ['typed', 'new', TURN],
    ]);
    expect(listeners.size).toBe(0);
    runTimers();
    expect(respawns()).toHaveLength(1);
  });
});

// The consent and unseen nudges reach the Coordinator's session through the
// same delivery as the role turn.
describe('a later bridge turn for a session whose role is still pending', () => {
  it('goes in at once after a refused respawn, when the session is free', async () => {
    setup({ waitingForAnswer: true });
    await assign();
    first.waitingForAnswer = false;
    refuseRespawn = true;
    flush(first);
    // That turn has ended; the role is still marked pending.
    first.busy = false;
    first.currentTurn = null;
    expect(first._coordinatorPending).toBe('assigned');
    await ctx.deliverCoordinatorTurn(first, 'a nudge');
    expect(typed().at(-1)).toEqual(['typed', 'old', 'a nudge']);
    expect(first.queuedMessages?.length ?? 0).toBe(0);
  });

  it('respawns first when a parked command left the role pending and the session is now free', async () => {
    setup({ waitingForAnswer: true });
    await assign();
    first.waitingForAnswer = false;
    first._deferredCommandText = '!effort high';
    flush(first);
    expect(typed()).toEqual([['typed', 'old', TURN]]);
    // The turn ended and the parked command was replayed.
    first.busy = false;
    first.currentTurn = null;
    first._deferredCommandText = null;
    await ctx.deliverCoordinatorTurn(first, 'a nudge');
    expect(log.filter(([what]) => what === 'respawn' || what === 'typed').slice(-2)).toEqual([
      ['respawn', 'coordinator'],
      ['typed', 'new', 'a nudge'],
    ]);
  });

  it('waits in the queue while the session is occupied', async () => {
    setup({ waitingForAnswer: true });
    await assign();
    await ctx.deliverCoordinatorTurn(first, 'a nudge');
    expect(typed()).toEqual([]);
    expect(first.queuedMessages).toHaveLength(2);
  });
});

// The real media router, wired the way index.js wires it: the gate is its
// in-flight count, and its onIdle is the flush.
describe('attachments that end without starting a turn', () => {
  const frame = (name, batch = undefined) => ({ type: 'image', blobRef: `blob-${name}`, contentType: 'image/png', name, batch });
  // Every blob is unfetchable, so no delivery ever starts a turn.
  function router(overrides = {}) {
    const fetches = [];
    const route = createJournalMediaRouter({
      isCanonicalSession: () => true,
      fetchMedia: () => new Promise((resolve) => { fetches.push(() => resolve(null)); }),
      buildSavedBlocks: () => [],
      injectText: () => true,
      injectBlocks: () => true,
      queueMedia: async () => {},
      publishNotice: () => {},
      log: { warn() {}, error() {} },
      onIdle: (session) => ctx.flushAfterMediaIdle?.(session),
      ...overrides,
    });
    mediaInFlight = () => route.hasInflightMedia(first);
    return { route, fetches };
  }
  const outcome = () => log.filter(([what]) => what === 'respawn' || what === 'typed');
  const RESPAWNED = [['respawn', 'coordinator'], ['typed', 'new', TURN]];

  afterEach(() => { vi.useRealTimers(); });

  it('one attachment: the respawn follows its end, and the turn goes to the new session', async () => {
    setup();
    const { route, fetches } = router();
    const routed = route(first, frame('a.png'), {});
    await assign();
    expect(first.queuedMessages).toHaveLength(1);
    expect(outcome()).toEqual([]);
    fetches[0]();
    await routed;
    await nextTick();
    expect(outcome()).toEqual(RESPAWNED);
  });

  it('two attachments: the first to end flushes nothing, the last one respawns', async () => {
    setup();
    const { route, fetches } = router();
    const one = route(first, frame('a.png'), {});
    const two = route(first, frame('b.png'), {});
    await assign();
    await nextTick();
    fetches[0]();
    await one;
    await nextTick();
    expect(outcome()).toEqual([]);
    expect(first.queuedMessages).toHaveLength(1);
    fetches[1]();
    await two;
    await nextTick();
    expect(outcome()).toEqual(RESPAWNED);
  });

  it('an incomplete batch: nothing at its last frame, the respawn when its quiet timer lets go', async () => {
    vi.useFakeTimers();
    setup();
    const { route, fetches } = router({ batchQuietMs: 5_000 });
    const routed = route(first, frame('a.png', { id: 'B1', index: 1, total: 3 }), {});
    await assign();
    await vi.advanceTimersByTimeAsync(0);
    fetches[0]();
    await routed;
    await vi.advanceTimersByTimeAsync(1_000);
    // The frame has settled, but the batch still holds the gate.
    expect(outcome()).toEqual([]);
    expect(first.queuedMessages).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(outcome()).toEqual(RESPAWNED);
  });
  it('a turn still running with busy cleared: the attachment ending flushes nothing, the turn end respawns', async () => {
    setup();
    const { route, fetches } = router();
    const routed = route(first, frame('a.png'), {});
    await assign();
    first.currentTurn = {};
    fetches[0]();
    await routed;
    await nextTick();
    expect(outcome()).toEqual([]);
    expect(first.queuedMessages).toHaveLength(1);
    first.currentTurn = null;
    expect(flush(first)).toBe(true);
    expect(outcome()).toEqual(RESPAWNED);
  });
});

describe('a bridge turn for a pending role while a turn runs with busy cleared', () => {
  it('waits for that turn to end, whose flush respawns first', async () => {
    setup({ waitingForAnswer: true });
    await assign();
    first.waitingForAnswer = false;
    first._deferredCommandText = '!effort high';
    flush(first);
    first._deferredCommandText = null;
    // The role is still pending, the queue is empty, and a turn is running
    // that the busy flag does not show.
    first.busy = false;
    expect(first.currentTurn).toBeTruthy();
    await ctx.deliverCoordinatorTurn(first, 'a nudge');
    expect(typed()).toEqual([['typed', 'old', TURN]]);
    expect(respawns()).toEqual([]);
    expect(first.queuedMessages).toHaveLength(1);
    // The turn ends; its end flushes the queue.
    first.currentTurn = null;
    expect(flush(first)).toBe(true);
    expect(log.filter(([what]) => what === 'respawn' || what === 'typed').slice(-2)).toEqual([
      ['respawn', 'coordinator'],
      ['typed', 'new', 'a nudge'],
    ]);
  });
});

describe('a new role after a refused respawn', () => {
  it('gets its own respawn attempt', async () => {
    setup({ waitingForAnswer: true });
    await assign();
    first.waitingForAnswer = false;
    refuseRespawn = true;
    flush(first);
    expect(first._coordinatorRespawnRefused).toBe(true);
    // The turn ends; the role is taken away and given back under a new question.
    first.busy = false;
    first.currentTurn = null;
    first.waitingForAnswer = true;
    await ctx.journalOnCoordinator(CONVO, { role: 'released' });
    await assign();
    expect(first._coordinatorRespawnRefused).toBe(false);
    refuseRespawn = false;
    first.waitingForAnswer = false;
    expect(flush(first)).toBe(true);
    expect(respawns()).toEqual([['respawn', 'coordinator']]);
    expect(typed().at(-1)).toEqual(['typed', 'new', TURN]);
  });
});
