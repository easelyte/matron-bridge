// Behavioural tests for the index.js side of mid-turn Claude steering: the
// journal busy branch, the shared writer, the result-handler hold and the
// backstop. The real functions are lifted out of index.js and run in a vm
// context with stubbed collaborators.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as steer from '../lib/claude-steer.js';
import { createClaudePublishGuard } from '../lib/claude-publish.js';
import { sendPrintInterrupt, applyInterruptAck } from '../lib/print-interrupt.js';
import * as replyBackground from '../lib/reply-background.js';
import { contextFullToNative } from '../lib/context-command.js';
import { tagSentNote, sentNoteOf, agentBlocks, markJournalOrigin, markBridgeOrigin, attachQueuedCleanup, queuedCleanupOf, planQueueFlush } from '../lib/queue-flush.js';
import { causesForAsk, causesForMemoryWrite, noteInputRead, endTurn, queueCauses, tagCauses, mergeIntoTurn, mergeCauses, beginTurn, beginOrJoinTurn, plainCause, isUsersOwn, markOwnTurn, isOwnTurn, ownTurnMustWait, inTurnNotUsersOwn } from '../lib/turn-cause.js';
import { hasQueuedCompact, isCompactCommand, isCompactEntry, compactBatchSize } from '../lib/compact-priority.js';
import { handleBusyQueueMagicWord, notifyQueuedMessage as realNotifyQueuedMessage } from '../lib/busy-queue.js';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function sourceOf(name) {
  let start = source.indexOf(`\nfunction ${name}(`);
  if (start === -1) start = source.indexOf(`\nasync function ${name}(`);
  if (start === -1) throw new Error(`function ${name} not found in index.js`);
  start += 1;
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}

const LIFTED = [
  'reportSessionSendFailure', 'notifyFinalUndeliveredQueue', 'retireSupersededQuestionCard', 'noteQuestionPromptEcho', 'journalHandleInboundEvent',
  'bumpTurnGeneration', 'printModeInterrupt', 'submitAnswer', 'approvePlanBuild', 'clearPendingInterrupt', 'sendToSession', 'dispatchMergedFlush', 'applyPendingAgentHandoff', 'sendAllQuestions', 'notifyUndeliveredQueue', 'steerableBatchText', 'claudeSteerEligible', 'trySteerEntry', 'tryCodexSteerEntry', 'codexSteerEligible', 'restoreAutoSteerCard', 'notifyUnconfirmedSteer', 'flushQueue', 'restoreQueuedBatch', 'commitSteeredMessage',
  'requeueSteeredMessages', 'settleDroppedSteers', 'releaseSteersToCli', 'requeueCancelledSteer',
  'requeueFailedSteer', 'journalQueueMedia', 'supersedePromptsForSteerHold', 'beginHeldSteerTurn', 'releaseStaleSteerHold',
  'steerQueuedIntoOpenTurn', 'handleClaudeEvent', 'journalRouteTextToSession', 'killSession', 'recreateSession',
];
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'new', 'await', 'async', 'super']);

function setup({ session: overrides = {}, steerEnabled = true, chatSteer = steerEnabled, itemSteer = steerEnabled } = {}) {
  const close = source.indexOf("  proc.on('close', (exitCode) => {");
  const closeBody = source.slice(close + "  proc.on('close', (exitCode) => {".length, source.indexOf('\n  });', close));
  const lifted = LIFTED.map(sourceOf).join('\n') + `\nfunction closeSession(session, exitCode, proc = session.proc) {${closeBody}\n}`;
  const stdinWrite = vi.fn();
  const session = {
    agent: 'claude', alive: true, busy: true, roomId: 'room', _turnInitSeen: true,
    proc: { stdin: { write: stdinWrite, writable: true } }, queuedMessages: null, queueNotifications: [],
    responseBuffer: 'partial reply', toolCalls: ['tool A'], turnCount: 0,
    totalUsage: { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_create: 0 },
    ...overrides,
  };
  const replies = [];
  const frames = [];
  const ctxObj = { sendReply: vi.fn(async (m) => { replies.push(m); }), sender: 'user' };
  const explicit = {
    console: { log() {}, warn() {}, error() {} },
    Date, JSON, Map, Set, Promise, Math, Number, String, Object, Array, Boolean, Error,
    setTimeout, clearTimeout,
    ...steer,
    ...replyBackground,
    REPLY_BACKGROUND_AFTER_MS: 20_000,
    claudePublish: createClaudePublishGuard(),
    sendPrintInterrupt, applyInterruptAck,
    CLAUDE_CHAT_STEER_ENABLED: chatSteer,
    CLAUDE_STEER_ENABLED: chatSteer || itemSteer,
    CLAUDE_STEER_CAUSE_KINDS: steer.steerCauseKinds({ chat: chatSteer, items: itemSteer }),
    CLAUDE_ITEM_STEER_ENABLED: itemSteer,
    roomId: 'room', cwd: '.', shuttingDown: false, chatWork: { begun: () => {} },
    AGENT_CODEX: 'codex',
    randomUUID: (() => { let n = 0; return () => `steer-uuid-${++n}`; })(),
    sessions: new Map(),
    journalMediaRouter: { hasInflightMedia: () => false },
    tagSentNote, sentNoteOf, agentBlocks, markJournalOrigin, markBridgeOrigin, attachQueuedCleanup, queuedCleanupOf, hasQueuedCompact, isCompactCommand, isCompactEntry, planQueueFlush, queueCauses, tagCauses, mergeIntoTurn, mergeCauses, beginTurn, beginOrJoinTurn, plainCause, isUsersOwn, markOwnTurn, isOwnTurn, ownTurnMustWait, inTurnNotUsersOwn,
    noteInputRead, endTurn: vi.fn(endTurn),
    pendingMediaMirror: () => [],
    contextFullToNative,
    AGENT_CLAUDE: 'claude',
    restartLatch: undefined,
    inflightMarker: { touch: vi.fn(), noteTurnStart: vi.fn(), noteTurnEnd: vi.fn() },
    foreignSessions: { end: vi.fn() },
    accountLock: { isLocked: () => false },
    planItems: { opened: vi.fn(), resolved: vi.fn() },
    journalPublisher: {
      flushCursor: vi.fn(),
      itemTaken: vi.fn(),
      publishPromptReply: vi.fn((convoId, payload) => frames.push({ convo_id: convoId, type: 'prompt_reply', payload })),
    },
    findSessionByClaudeSessionId: (convoId) => convoId === 'convo' ? session : null,
    journalInputConsumer: Object.assign(vi.fn(), { queueRelease: null }),
    releaseReconcilePending: () => false,
    journalConvoIdFor: () => 'convo',
    journalSessionCommandCtx: () => ctxObj,
    dispatchJournalBridgeCommand: vi.fn(async () => false),
    dispatchPlanBuild: vi.fn(async () => false),
    dispatchJournalRescueKeystroke: vi.fn(async () => false),
    dispatchBusyQueueMagicWord: vi.fn(async () => false),
    runCodexControl: vi.fn(async () => false),
    effortFlowHoldsInput: () => false,
    isIvSlashPassthrough: () => false,
    notifyQueuedMessage: vi.fn(async () => {}),
    dispatchDeferredCommand: vi.fn(() => false),
    flushPendingSessionQueue: vi.fn(() => true),
    maybeFlushRoomDelivery: vi.fn(),
    commitDispatchedUserTurn: vi.fn(),
    sendTextToSession: vi.fn(() => true),
    extractTextContent: (event) => event.result || '',
    claudeLogin: { ok: vi.fn(), fail: vi.fn() },
    noteAssistantUsage: () => {},
    takeTurnUsage: () => [],
    isLoginExpiredText: () => false,
    isSidechainEvent: () => false,
    sessionHasBackgroundWork: () => false,
    loadPersistedSessions: () => ({}),
    // Module-level state the lifted functions share.
    requeuedSteerAt: new WeakMap(),
    journalPublishUserItem: vi.fn(),
    // Passed by reference (not called) in the busy branch.
    formatQueueSummary: vi.fn(), clearQueueNotifications: vi.fn(),
    emitRelease: vi.fn(),
    handleBusyQueueMagicWord: vi.fn(handleBusyQueueMagicWord),
    pendingFlushBatch: (session) => session.queuedMessages || [],
  };
  // Every other function the lifted code calls becomes an inert stub; they
  // are output/journal side effects these tests do not assert on.
  const context = { ...explicit };
  for (const [, name] of lifted.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (KEYWORDS.has(name) || name in context || LIFTED.includes(name)) continue;
    context[name] = vi.fn();
  }
  for (const [name] of lifted.matchAll(/(?<![.\w$])[A-Z][A-Z0-9_]{2,}(?![\w$])/g)) {
    if (!(name in context)) context[name] = null;
  }
  vm.createContext(context);
  vm.runInContext(lifted, context);
  context.sessions.set(session.roomId, session);
  return { session, context, stdinWrite, replies, frames, ctxObj };
}

const lifecycle = (state, uuid = 'steer-uuid-1') => ({ type: 'command_lifecycle', command_uuid: uuid, state });
const result = (text = 'done') => ({ type: 'result', result: text, usage: { input_tokens: 1, output_tokens: 1 } });

afterEach(() => vi.useRealTimers());

describe('steer refusal logging', () => {
  const userEntry = (text = 'secret words') => Object.assign(markJournalOrigin([{ type: 'text', text }]), { cause: userCause });
  function logged(h) {
    const log = vi.fn();
    h.context.console.log = log;
    return log;
  }

  it('logs the canSteerClaude reason without the message text', () => {
    const h = setup({ session: { pendingInterrupt: { id: 1 } } });
    const log = logged(h);
    expect(h.context.trySteerEntry(h.session, userEntry())).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('[steer] not steered, room room: interrupt-pending');
  });

  it('logs queue length and first entry causes for queue-not-empty', () => {
    const queued = Object.assign(markJournalOrigin([{ type: 'text', text: 'first' }]), { cause: [{ kind: 'item_reply', at: 1 }] });
    const h = setup({ session: { queuedMessages: [queued] } });
    const log = logged(h);
    expect(h.context.trySteerEntry(h.session, userEntry())).toBe(false);
    expect(log).toHaveBeenCalledWith('[steer] not steered, room room: queue-not-empty (queue length 1, first entry causes [item_reply])');
  });

  it('logs which flag is set for awaiting-answer', () => {
    const h = setup({ session: { waitingForAnswer: true, pendingPlan: {} } });
    const log = logged(h);
    h.context.trySteerEntry(h.session, userEntry());
    expect(log).toHaveBeenCalledWith('[steer] not steered, room room: awaiting-answer (waitingForAnswer,pendingPlan)');
  });

  it('logs not-steerable-text and not-user-cause for the pre-checks', () => {
    const h = setup();
    const log = logged(h);
    h.context.trySteerEntry(h.session, Object.assign(markJournalOrigin([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), { cause: userCause }));
    h.context.trySteerEntry(h.session, markJournalOrigin([{ type: 'text', text: 'no cause' }]));
    expect(log.mock.calls.map((c) => c[0])).toEqual([
      '[steer] not steered, room room: not-steerable-text',
      '[steer] not steered, room room: not-user-cause',
    ]);
  });

  it('logs when flushQueue refuses after eligibility passed', () => {
    const h = setup({ session: { _deferredCommandText: undefined } });
    h.context.flushQueue = () => false;
    const log = logged(h);
    expect(h.context.trySteerEntry(h.session, userEntry())).toBe(false);
    expect(log).toHaveBeenCalledWith('[steer] not steered, room room: flush-refused');
  });

  it.each([
    ['steer-disabled', { steerEnabled: false }],
    ['agent=undefined', { session: { agent: undefined } }],
    // A Codex session takes the Codex gate (canSteerCodex); without a codex
    // adapter it is refused there.
    ['not-codex', { session: { agent: 'codex' } }],
    ['not-busy', { session: { busy: false } }],
  ])('logs %s only when requested', (reason, options) => {
    const h = setup(options);
    const log = logged(h);
    expect(h.context.claudeSteerEligible(h.session, [userEntry()])).toBe(false);
    expect(log).not.toHaveBeenCalled();
    expect(h.context.trySteerEntry(h.session, userEntry())).toBe(false);
    expect(log).toHaveBeenCalledExactlyOnceWith(`[steer] not steered, room room: ${reason}`);
    expect(h.stdinWrite).not.toHaveBeenCalled();
  });

  it('stays silent for a later refusal when logging is not requested', () => {
    const h = setup({ session: { pendingInterrupt: { id: 1 } } });
    const log = logged(h);
    expect(h.context.claudeSteerEligible(h.session, [userEntry()])).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });
});

describe('private timing at the transport', () => {
  it('sends a queued /context-full as /context', () => {
    const h = setup({ session: { busy: false } });
    const entry = tagSentNote([{ type: 'text', text: '/context-full' }], 'private time');
    h.context.dispatchMergedFlush(h.session, [entry]);
    expect(JSON.parse(h.stdinWrite.mock.calls[0][0]).message.content).toEqual([{ type: 'text', text: '/context' }]);
    expect(h.session._contextFullOnce).toBe(true);
  });

  it('sends the note once to print mode while the steer history and queue stay clean', async () => {
    const h = setup();
    await h.context.journalRouteTextToSession(h.session, 'hello', { causes: userCause, note: 'private time' });
    const turn = JSON.parse(h.stdinWrite.mock.calls[0][0]);
    expect(turn.message.content.map(b => b.text)).toEqual(['hello\nprivate time']);
    expect(JSON.stringify(h.frames)).not.toContain('private time');
    const [pending] = h.session._steered.values();
    expect(pending.historyText).toBe('hello');
    expect(pending.blocks).toEqual([{ type: 'text', text: 'hello' }]);
  });

  it('keeps private timing out of foreign input and gives interactive mode its own line', () => {
    const h = setup({ session: { busy: false, iv: { sendText: vi.fn() } } });
    const blocks = tagSentNote([{ type: 'text', text: 'hello' }], 'private time');
    h.context.sendToSession(h.session, blocks, { skipJournalMirror: true });
    expect(h.session.iv.sendText).toHaveBeenCalledWith('hello\n\nprivate time');
    h.session.foreignTurn = { person: 'bob' };
    h.context.sendToSession(h.session, blocks, { skipJournalMirror: true, foreign: true });
    expect(h.session.iv.sendText).toHaveBeenLastCalledWith('hello');
  });
});

describe('item turn steering wiring', () => {
  it('steers item replies through the same helper as chat, carrying the reply cause', () => {
    const start = source.indexOf('const itemTurnRouter = createItemTurnRouter({');
    const wiring = source.slice(start, source.indexOf('\n});', start));
    expect(wiring).toContain('return trySteerEntry(session, entry, {');
    expect(wiring).toContain('entry.steerSource = source;');
    expect(wiring).not.toContain('STEER_NOTICE');
  });
});

const userCause = [{ kind: 'user_message', ref: 'convo:5', at: 1 }];
const reminderCause = [{ kind: 'reminder', at: 1 }];

describe('shared running-turn writer', () => {
  it.each(['media', 'reminder'])('tracks a forced %s flush and holds its follow-up', (kind) => {
    vi.useFakeTimers();
    const h = setup({ session: { _steerLifecycleSeen: true } });
    const blocks = kind === 'media' ? [{ type: 'image', source: { type: 'base64', data: 'image' } }]
      : [{ type: 'text', text: 'Reminder: check progress' }];
    const entry = tagCauses(blocks, reminderCause);
    expect(h.context.flushQueue(h.session, [entry], { convoId: 'convo', entries: [] })).toBe(true);
    expect(h.stdinWrite).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.stdinWrite.mock.calls[0][0]).message.content).toEqual(blocks);
    expect(h.session._steered.get('steer-uuid-1').state).toBe('written');
    expect(h.session._turnInitSeen).toBe(true);
    expect(h.session.responseBuffer).toBe('partial reply');
    expect(h.context.commitDispatchedUserTurn).not.toHaveBeenCalled();
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(true);
    expect(h.session._steerHold).toBeTruthy();
  });

  it('keeps the original writer behaviour with the feature disabled', () => {
    const h = setup({ steerEnabled: false });
    expect(h.context.sendToSession(h.session, [{ type: 'text', text: 'follow up' }])).toBe(true);
    expect(JSON.parse(h.stdinWrite.mock.calls[0][0]).uuid).toBeUndefined();
    expect(h.session._steered).toBeUndefined();
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledTimes(1);
  });

  it.each(['dead', 'exited', 'signal', 'replaced', 'removed', 'stopped'])('reports failed writes when the session is %s', (state) => {
    const h = setup();
    h.context.sendToSession(h.session, [{ type: 'text', text: 'follow up' }]);
    if (state === 'dead') h.session.alive = false;
    if (state === 'exited') h.session.proc.exitCode = 0;
    if (state === 'signal') h.session.proc.signalCode = 'SIGTERM';
    if (state === 'replaced') h.context.sessions.set('room', { alive: true });
    if (state === 'removed') h.context.sessions.delete('room');
    if (state === 'stopped') h.session._autoStopped = true;
    h.stdinWrite.mock.calls[0][1](new Error('write failed'));
    expect(h.session.queuedMessages).toBeNull();
    expect(h.context.notifyQueuedMessage).not.toHaveBeenCalled();
    expect(h.context.journalPublishNotice).toHaveBeenCalledWith('convo',
      "⚠️ Couldn't deliver your queued message — the session ended before it was sent.");
  });

  it.each([userCause, null])('restores text editing on a failed typed steer with causes %j', (causes) => {
    const h = setup();
    h.context.sendToSession(h.session, [{ type: 'text', text: 'follow up' }], { causes });
    h.stdinWrite.mock.calls[0][1](new Error('write failed'));
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledWith(h.session, 'follow up', expect.objectContaining({
      editMode: 'replace', fullText: 'follow up',
    }));
  });

  it.each([
    ['/compact', null],
    ['/compact keep the summary', null],
    ['//compact', 'replace'],
  ])('restores the normal queue edit mode for a failed send-now of %s', (text, editMode) => {
    const h = setup();
    const entry = tagCauses(markJournalOrigin([{ type: 'text', text }]), userCause);
    expect(h.context.flushQueue(h.session, [entry], { convoId: 'convo', entries: [] })).toBe(true);
    h.stdinWrite.mock.calls[0][1](new Error('write EPIPE'));
    expect(h.session.queuedMessages).toHaveLength(1);
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledWith(h.session, text, expect.objectContaining({
      editMode, fullText: text,
    }));
  });

  it.each([1, 2])('reports %i messages requeued by EPIPE before a final close, once', (count) => {
    const h = setup();
    const queued = Array.from({ length: count }, (_, i) =>
      tagCauses(markJournalOrigin([{ type: 'text', text: `follow up ${i}` }]), userCause));
    h.context.flushQueue(h.session, queued, { convoId: 'convo', entries: [] });
    const callback = h.stdinWrite.mock.calls[0][1];
    callback(new Error('write EPIPE'));
    expect(h.session.alive).toBe(true);
    expect(h.session.queuedMessages).toHaveLength(count);
    expect(h.context.journalPublishNotice).not.toHaveBeenCalled();
    h.context.closeSession(h.session, 0);
    callback(new Error('write EPIPE'));
    expect(h.context.sessions.has('room')).toBe(false);
    expect(h.context.journalPublishNotice).toHaveBeenCalledExactlyOnceWith('convo', count > 1
      ? "⚠️ Couldn't deliver 2 queued messages — the session ended before they were sent."
      : "⚠️ Couldn't deliver your queued message — the session ended before it was sent.");
  });

  it('carries an EPIPE requeue through auto-restart without an undelivered notice', () => {
    const h = setup();
    h.context.shouldAutoRestart.mockReturnValue(true);
    h.context.createSession.mockReturnValue({});
    h.context.journalInputConsumer.queueRelease = { carryForward: vi.fn() };
    h.context.sendToSession(h.session, [{ type: 'text', text: 'follow up' }]);
    h.stdinWrite.mock.calls[0][1](new Error('write EPIPE'));
    h.context.closeSession(h.session, 1);
    expect(h.context.sessions.get('room').queuedMessages).toBe(h.session.queuedMessages);
    expect(h.context.journalPublishNotice).not.toHaveBeenCalled();
  });

  it.each(['exit', 'signal'])('retains a failed steer between %s and close for auto-restart', (event) => {
    const h = setup({ session: { restartCount: 0 } });
    vm.runInContext(sourceOf('shouldAutoRestart'), h.context);
    const restarted = {};
    h.context.createSession.mockReturnValue(restarted);
    h.context.journalInputConsumer.queueRelease = { carryForward: vi.fn() };
    h.context.sendToSession(h.session, [{ type: 'text', text: 'follow up' }]);
    h.session.proc.exitCode = event === 'exit' ? 1 : null;
    h.session.proc.signalCode = event === 'signal' ? 'SIGTERM' : null;
    const callback = h.stdinWrite.mock.calls[0][1];
    callback(new Error('write EPIPE'));
    expect(h.session._steered.size).toBe(1);
    expect(h.context.journalPublishNotice).not.toHaveBeenCalled();
    expect(h.context.notifyQueuedMessage).not.toHaveBeenCalled();
    h.context.closeSession(h.session, h.session.proc.exitCode);
    callback(new Error('write EPIPE'));
    expect(restarted.queuedMessages).toEqual([[{ type: 'text', text: 'follow up' }]]);
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledTimes(1);
    expect(h.context.journalPublishNotice).not.toHaveBeenCalled();
  });

  it.each(['clean exit', 'restart limit', 'resume failure', 'shutdown'])('reports a failed steer after a final %s', (reason) => {
    const h = setup({ session: { restartCount: reason === 'restart limit' ? 3 : 0 } });
    vm.runInContext(sourceOf('shouldAutoRestart'), h.context);
    h.context.sendToSession(h.session, [{ type: 'text', text: 'follow up' }]);
    h.session.proc.exitCode = reason === 'clean exit' ? 0 : 1;
    h.session._resumeFailed = reason === 'resume failure';
    h.context.shuttingDown = reason === 'shutdown';
    h.stdinWrite.mock.calls[0][1](new Error('write EPIPE'));
    expect(h.session._steered.size).toBe(0);
    h.context.closeSession(h.session, h.session.proc.exitCode);
    expect(h.context.notifyQueuedMessage).not.toHaveBeenCalled();
    expect(h.context.journalPublishNotice).toHaveBeenCalledExactlyOnceWith('convo',
      "⚠️ Couldn't deliver your queued message — the session ended before it was sent.");
  });

  it.each([false, true])('leaves transferred queue notices to the replacement (steering enabled: %s)', (steerEnabled) => {
    const queued = [[{ type: 'text', text: 'follow up' }]];
    const h = setup({ steerEnabled, session: { queuedMessages: queued } });
    const next = { alive: true, busy: false };
    h.context.createSession.mockImplementation(() => {
      h.context.sessions.set('room', next);
      return next;
    });
    h.context.journalInputConsumer.queueRelease = { carryForward: vi.fn() };
    h.context.flushPendingSessionQueue.mockImplementation((session) => {
      session.queuedMessages = null;
      return true;
    });
    expect(h.context.recreateSession('room', {}, h.ctxObj)).toBe(next);
    expect(h.context.flushPendingSessionQueue).toHaveBeenCalledWith(next);
    expect(h.session.queuedMessages).toBe(queued);
    expect(h.session._queueTransferred).toBe(steerEnabled ? true : undefined);
    h.context.closeSession(h.session, 0);
    expect(h.context.journalPublishNotice).not.toHaveBeenCalled();
    // A later queue on the replacement still gets its own final notice.
    next.queuedMessages = queued;
    h.context.notifyFinalUndeliveredQueue(next, []);
    expect(h.context.journalPublishNotice).toHaveBeenCalledTimes(steerEnabled ? 1 : 0);
  });

  it('restores item reply editing and source on a restart', () => {
    const h = setup();
    const entry = tagCauses(markJournalOrigin([{ type: 'text', text: 'reply' }]), [{ kind: 'item_reply', at: 1 }]);
    entry.steerSource = { item_id: 'item', comment_id: 'comment' };
    expect(h.context.trySteerEntry(h.session, entry)).toBe(true);
    h.context.killSession(h.session, 'SIGTERM', { preserveQueue: true });
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledWith(h.session, 'reply', expect.objectContaining({
      editMode: 'resend', source: entry.steerSource,
    }));
  });

  it('reports every unstarted message in a merged batch on final exit', () => {
    const h = setup();
    const queued = ['first', 'second'].map(text => tagCauses(markJournalOrigin([{ type: 'text', text }]), userCause));
    h.context.flushQueue(h.session, queued, { convoId: 'convo', entries: [] });
    h.context.killSession(h.session);
    expect(h.context.journalPublishNotice).toHaveBeenCalledWith('convo',
      "⚠️ Couldn't deliver 2 queued messages — the session ended before they were sent.");
    expect(h.context.notifyQueuedMessage).not.toHaveBeenCalled();
    h.context.killSession(h.session);
    expect(h.context.journalPublishNotice).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('retires question cards with a targeted prompt reply (echo delayed: %s)', (delayed) => {
    const sendButtonMessage = vi.fn();
    const h = setup({ session: { pendingQuestions: [{ question: 'Which?', options: [{ label: 'A' }] }], sendButtonMessage } });
    h.context.sendAllQuestions(h.session);
    expect(h.session.questionPromptIds).toEqual(['steer-uuid-1']);
    expect(sendButtonMessage.mock.calls[0][3]).toMatchObject({ prompt_id: 'steer-uuid-1', mode: 'pick_one' });
    const echo = { type: 'prompt', sender: 'agent:bridge', convo_id: 'convo', seq: 42,
      payload: sendButtonMessage.mock.calls[0][3] };
    if (!delayed) h.context.journalHandleInboundEvent(echo);
    h.session.waitingForAnswer = 'text-reply';
    h.context.supersedePromptsForSteerHold(h.session, {});
    if (delayed) {
      expect(h.frames).toEqual([]);
      h.context.journalHandleInboundEvent(echo);
    }
    expect(h.frames).toEqual([{ convo_id: 'convo', type: 'prompt_reply', payload: {
      target_seq: 42, choice: null, text: steer.STEER_PROMPT_SUPERSEDED_NOTICE,
    } }]);
    expect(h.context.emitRelease).not.toHaveBeenCalled();
    h.context.journalHandleInboundEvent(echo);
    expect(h.frames).toHaveLength(1);
  });

  it.each(['close', 'kill'])('combines queued and unstarted steer counts on final %s, once', (exit) => {
    const h = setup();
    const batch = ['first', 'second'].map(text => tagCauses(markJournalOrigin([{ type: 'text', text }]), userCause));
    h.context.flushQueue(h.session, batch, { convoId: 'convo', entries: [] });
    h.session.queuedMessages = [[{ type: 'text', text: 'third' }]];
    if (exit === 'kill') h.context.killSession(h.session);
    h.context.closeSession(h.session, 0);
    expect(h.context.journalPublishNotice).toHaveBeenCalledExactlyOnceWith('convo',
      "⚠️ Couldn't deliver 3 queued messages — the session ended before they were sent.");
  });

  it('forgets normally answered question cards without retiring them again on echo', () => {
    const h = setup({ session: {
      pendingQuestions: [{ question: 'Which?', options: [{ label: 'A' }] }],
      sendButtonMessage: vi.fn(), waitingForAnswer: 'text-reply',
    } });
    h.context.sendAllQuestions(h.session);
    vm.runInContext(sourceOf('submitAnswer'), h.context);
    h.context.submitAnswer(h.session, 'A');
    expect(h.session.questionPromptCards.size).toBe(0);
    h.context.journalHandleInboundEvent({ type: 'prompt', sender: 'agent:bridge', convo_id: 'convo', seq: 42,
      payload: { prompt_id: 'steer-uuid-1' } });
    expect(h.frames).toEqual([]);
    expect(h.context.sendTextToSession).toHaveBeenCalledWith(h.session, 'A', { skipJournalMirror: true, causes: null, note: null });
  });

  it('keeps the running turn and reports an immediate steering write failure', () => {
    const currentTurn = { causes: userCause, startedAt: 1 };
    const sendCallback = vi.fn();
    const h = setup({ session: { currentTurn, sendCallback } });
    h.stdinWrite.mockImplementation(() => { throw new Error('EPIPE'); });
    expect(h.context.sendToSession(h.session, [{ type: 'text', text: 'follow up' }])).toBe(false);
    expect(h.session.busy).toBe(true);
    expect(h.session.currentTurn).toBe(currentTurn);
    expect(h.context.endTurn).not.toHaveBeenCalled();
    expect(h.context.inflightMarker.noteTurnEnd).not.toHaveBeenCalled();
    expect(h.context.journalSessionState).not.toHaveBeenCalled();
    expect(h.context.journalActivity).not.toHaveBeenCalled();
    expect(sendCallback).toHaveBeenCalledExactlyOnceWith('Could not send the message to Claude: EPIPE');
    expect(h.session._steered.size).toBe(0);
  });

  it.each([false, true])('consumes a steered handoff only after a successful write (throws: %s)', (throws) => {
    const pending = { prompt: 'Shared context', toIndex: 2 };
    const h = setup({ session: { _pendingAgentHandoff: pending } });
    h.context.persistSession = vi.fn();
    h.context.recordConversationMessage = vi.fn();
    vm.runInContext(sourceOf('commitDispatchedUserTurn'), h.context);
    h.context.prependHandoffPrompt.mockImplementation((blocks) => [{ type: 'text', text: pending.prompt }, ...blocks]);
    if (throws) h.stdinWrite.mockImplementation(() => { throw new Error('EPIPE'); });
    expect(h.context.sendToSession(h.session, [{ type: 'text', text: 'follow up' }])).toBe(!throws);
    expect(JSON.parse(h.stdinWrite.mock.calls[0][0]).message.content[0].text).toBe(pending.prompt);
    expect(h.session._pendingAgentHandoff).toBe(throws ? pending : null);
    expect(h.context.recordConversationMessage).not.toHaveBeenCalled();
    if (!throws) {
      expect(h.session._agentHistoryCursor).toBe(2);
      h.context.handleClaudeEvent(h.session, lifecycle('started'));
      expect(h.context.recordConversationMessage).toHaveBeenCalledWith(h.session, 'user', 'follow up');
    }
  });
});

describe('journal text into a running Claude turn', () => {
  it('steers plain typed text through flushQueue: one stdin line with a uuid, nothing queued, notice posted', async () => {
    const h = setup();
    await h.context.journalRouteTextToSession(h.session, 'also check the tests', { causes: userCause });
    expect(h.stdinWrite).toHaveBeenCalledTimes(1);
    const line = JSON.parse(h.stdinWrite.mock.calls[0][0]);
    expect(line).toMatchObject({ type: 'user', uuid: 'steer-uuid-1', session_id: '', parent_tool_use_id: null });
    expect(line.message.content).toEqual([{ type: 'text', text: 'also check the tests' }]);
    expect(h.session.queuedMessages).toBeNull();
    expect(h.context.notifyQueuedMessage).not.toHaveBeenCalled();
    expect(h.replies).toEqual([steer.STEER_NOTICE]);
    expect(h.session.responseBuffer).toBe('partial reply');
    expect(h.session.toolCalls).toEqual(['tool A']);
    expect(h.session.busy).toBe(true);
    expect(h.session._steered.get('steer-uuid-1').state).toBe('written');
    // History waits for the CLI to start the message.
    expect(h.context.commitDispatchedUserTurn).not.toHaveBeenCalled();
    expect(h.context.journalSessionState).not.toHaveBeenCalled();
    // The queued card (if any) is retired, as for any flushed batch.
    expect(h.context.finalizeSentQueue).toHaveBeenCalledTimes(1);
  });

  it('merges the message cause into the running turn and keeps the turn cause list intact', async () => {
    const running = [{ kind: 'routine', ref: 'routine:nightly@t', at: 1 }];
    const h = setup({ session: { currentTurn: { causes: running, startedAt: 1 } } });
    await h.context.journalRouteTextToSession(h.session, 'also check the tests', { causes: userCause });
    expect(h.session.currentTurn.causes.map(c => c.kind)).toEqual(['routine', 'user_message']);
    expect(h.session.currentTurn.causes[1].ref).toBe('convo:5');
  });

  it('keeps the merged causes on the turn the CLI runs for a held steer', async () => {
    const h = setup({ session: { currentTurn: { causes: [{ kind: 'user_message', ref: 'convo:1', at: 1 }], startedAt: 1 } } });
    await h.context.journalRouteTextToSession(h.session, 'follow up', { causes: [{ kind: 'user_message', ref: 'convo:2', at: 2 }] });
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.context.handleClaudeEvent(h.session, result('first reply'));
    expect(h.session.busy).toBe(true);
    expect(h.session.currentTurn.causes.map(c => c.ref)).toEqual(['convo:1', 'convo:2']);
    expect(h.context.endTurn).not.toHaveBeenCalled();
    h.context.handleClaudeEvent(h.session, lifecycle('started'));
    h.context.handleClaudeEvent(h.session, result('second reply'));
    expect(h.session.busy).toBe(false);
    expect(h.context.endTurn).toHaveBeenCalledTimes(1);
  });

  it('falls back to the queue when the stdin write throws', async () => {
    const h = setup();
    h.stdinWrite.mockImplementation(() => { throw new Error('EPIPE'); });
    await h.context.journalRouteTextToSession(h.session, 'also check the tests', { causes: userCause });
    expect(h.session.queuedMessages).toHaveLength(1);
    expect(h.session.queuedMessages[0]).toEqual([{ type: 'text', text: 'also check the tests' }]);
    expect(h.session.queueNotifications).toEqual([]);
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledTimes(1);
    expect(h.replies).toEqual([]);
    expect(h.session._steered?.size ?? 0).toBe(0);
  });

  it('falls back to the queue when the turn has already ended (not busy: nothing is written into a dead turn)', async () => {
    const h = setup({ session: { busy: false } });
    expect(h.context.claudeSteerEligible(h.session, [markJournalOrigin([{ type: 'text', text: 'late' }])])).toBe(false);
    expect(h.context.trySteerEntry(h.session, Object.assign(markJournalOrigin([{ type: 'text', text: 'late' }]), { cause: userCause }))).toBe(false);
    expect(h.stdinWrite).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toBeNull();
  });

  it('a steer the CLI never started goes back on the queue when the turn is over', () => {
    const h = setup();
    h.context.sendToSession(h.session, [{ type: 'text', text: 'late words' }]);
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.context.handleClaudeEvent(h.session, lifecycle('cancelled'));
    expect(h.session.queuedMessages).toHaveLength(1);
    expect(h.session.queuedMessages[0]).toEqual([{ type: 'text', text: 'late words' }]);
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledTimes(1);
  });

  it('a requeued steer keeps its causes', async () => {
    const h = setup();
    await h.context.journalRouteTextToSession(h.session, 'late words', { causes: userCause });
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.context.handleClaudeEvent(h.session, lifecycle('cancelled'));
    expect(h.session.queuedMessages).toHaveLength(1);
    expect(h.session.queuedMessages[0].cause.map(c => c.ref)).toEqual(['convo:5']);
  });

  const queuedCases = [
    ['a non-empty queue', { queuedMessages: [markJournalOrigin([{ type: 'text', text: 'earlier' }])] }, {}],
    ['a pending interrupt', { pendingInterrupt: { cancel() {} } }, {}],
    ['a turn the CLI has not opened yet', { _turnInitSeen: false }, {}],
    ['a Codex session', { agent: 'codex' }, {}],
    ['an interactive session', { iv: { alive: true } }, {}],
    ['a turn another person started', { foreignTurn: { person: 'p' } }, {}],
    ['a non-user source (timer, reminder, carry-on)', {}, { causes: reminderCause }],
    ['a message with no cause', {}, { causes: null }],
  ];
  it.each(queuedCases)('queues as before for %s', async (_label, sessionOverrides, opts) => {
    const h = setup({ session: sessionOverrides });
    const before = h.session.queuedMessages?.length || 0;
    await h.context.journalRouteTextToSession(h.session, 'also check the tests', { causes: userCause, ...opts });
    expect(h.stdinWrite).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toHaveLength(before + 1);
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledTimes(1);
  });

  it('queues a /compact as before (and it still jumps the queue)', async () => {
    const h = setup();
    await h.context.journalRouteTextToSession(h.session, '/compact', { causes: userCause });
    expect(h.stdinWrite).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toHaveLength(1);
  });

  it('flag off (the default): every mid-turn message queues exactly as before', async () => {
    const h = setup({ steerEnabled: false });
    await h.context.journalRouteTextToSession(h.session, 'also check the tests', { causes: userCause });
    expect(h.stdinWrite).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toHaveLength(1);
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledTimes(1);
    expect(h.replies).toEqual([]);
    expect(h.session._steered).toBeUndefined();
  });

  it('flag off: an explicit flush (send) mid-turn does not steer either', () => {
    const h = setup({ steerEnabled: false });
    const entry = Object.assign(markJournalOrigin([{ type: 'text', text: 'x' }]), { cause: userCause });
    expect(h.context.claudeSteerEligible(h.session, [entry])).toBe(false);
  });

  it('an explicit flush (send) of the queued batch steers it when the flag is on', () => {
    const h = setup();
    const entry = Object.assign(markJournalOrigin([{ type: 'text', text: 'x' }]), { cause: userCause });
    const queue = [entry];
    h.session.queuedMessages = null;
    expect(h.context.flushQueue(h.session, queue, { convoId: 'convo', entries: [] })).toBe(true);
    expect(h.stdinWrite).toHaveBeenCalledTimes(1);
    expect(h.session.currentTurn.causes.map(c => c.kind)).toContain('user_message');
  });

  it('mirrors none of it itself: journal-origin text is not re-published', async () => {
    const h = setup();
    await h.context.journalRouteTextToSession(h.session, 'also check the tests', { causes: userCause });
    expect(h.context.journalPublishUserItem).not.toHaveBeenCalled();
  });
});
describe('a reply that must start a turn of its own', () => {
  const itemTap = [{ kind: 'item_tap', ref: 'item:7@y', at: 1 }];
  const roomTurn = () => ({ causes: [{ kind: 'room_message', ref: 'room:r@5', at: 1 }], startedAt: 1 });
  const usersTurn = () => ({ causes: [{ kind: 'item_tap', ref: 'item:7@x', at: 1 }], startedAt: 1 });
  const tap = () => markOwnTurn(Object.assign(markJournalOrigin([{ type: 'text', text: 'tapped "Send it"' }]), { cause: itemTap }));

  it('is not written into a turn a room message started, and that turn keeps its causes', () => {
    const h = setup({ session: { currentTurn: roomTurn() }, chatSteer: false, itemSteer: true });
    expect(h.context.trySteerEntry(h.session, tap())).toBe(false);
    expect(h.stdinWrite).not.toHaveBeenCalled();
    expect(h.session.currentTurn.causes.map(c => c.kind)).toEqual(['room_message']);
    expect(h.session.queuedMessages).toBeNull();
  });

  it('is not written into a running turn whose start is unknown', () => {
    const h = setup({ session: { currentTurn: null }, chatSteer: false, itemSteer: true });
    expect(h.context.trySteerEntry(h.session, tap())).toBe(false);
    expect(h.stdinWrite).not.toHaveBeenCalled();
  });

  it('still goes into a turn the user started', () => {
    const h = setup({ session: { currentTurn: usersTurn() }, chatSteer: false, itemSteer: true });
    expect(h.context.trySteerEntry(h.session, tap())).toBe(true);
    expect(h.stdinWrite).toHaveBeenCalledTimes(1);
  });

  it('stays queued, with a notice, when asked to go now into a turn a room message started', () => {
    const h = setup({ session: { currentTurn: roomTurn() }, chatSteer: false, itemSteer: true });
    const batch = [tap()];
    expect(h.context.flushQueue(h.session, batch, { convoId: 'convo', entries: [] })).toBe(false);
    expect(h.stdinWrite).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toEqual(batch);
    expect(h.session.currentTurn.causes.map(c => c.kind)).toEqual(['room_message']);
    expect(h.context.journalPublishNotice).toHaveBeenCalledWith('convo', expect.stringContaining('starts a turn of its own'));
  });

  it('does not go into a turn a room message has just opened', () => {
    const h = setup({ session: { _turnInitSeen: false, currentTurn: roomTurn() }, chatSteer: false, itemSteer: true });
    h.session.queuedMessages = [tap()];
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(h.context.handleBusyQueueMagicWord).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toHaveLength(1);
  });

  it('starts a turn with the tap as its only cause once the session is free', () => {
    const h = setup({ session: { busy: false, currentTurn: null }, chatSteer: false, itemSteer: true });
    expect(h.context.flushQueue(h.session, [tap()], { convoId: 'convo', entries: [] })).toBe(true);
    expect(h.session.currentTurn.causes.map(c => c.kind)).toEqual(['item_tap']);
  });

  it('stays queued when a flush is tried while a room message\'s turn is paused at a prompt', () => {
    const h = setup({ session: { busy: false, currentTurn: roomTurn() }, chatSteer: false, itemSteer: true });
    const batch = [tap()];
    expect(h.context.flushQueue(h.session, batch, { convoId: 'convo', entries: [] })).toBe(false);
    expect(h.stdinWrite).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toEqual(batch);
    expect(h.session.currentTurn.causes.map(c => c.kind)).toEqual(['room_message']);
  });

  it('holds the turn-end flush too while such a turn is open, and queues an idle reply for it', () => {
    const flush = sourceOf('flushPendingSessionQueue');
    expect(flush).toContain('if (ownTurnMustWait(session, queue.slice(0, batchSize))) return false;');
    expect(flush.indexOf('ownTurnMustWait(')).toBeLessThan(flush.indexOf('queueFlushNotice('));
    expect(source).toContain('queueWhenIdle: (session, cause) => itemReplyStartsOwnTurn(session, cause) && inTurnNotUsersOwn(session),');
  });

  it('marks a reply or tap on the Coordinator\'s item, and no other session\'s', () => {
    const wiring = sourceOf('itemReplyStartsOwnTurn');
    expect(wiring).toContain('isUsersOwn(');
    expect(wiring).toContain('session?.coordinator === true');
    expect(source).toContain('if (itemReplyStartsOwnTurn(session, cause)) markOwnTurn(entry);');
    expect(source).toContain('ownTurn: !bridgeOrigin && itemReplyStartsOwnTurn(session, cause),');
  });
});

describe('default switches: item replies steer, typed messages queue', () => {
  const itemReply = [{ kind: 'item_reply', ref: 'item:7@x', at: 1 }];
  const itemTap = [{ kind: 'item_tap', ref: 'item:7@y', at: 1 }];
  const entry = (text, cause) => Object.assign(markJournalOrigin([{ type: 'text', text }]), { cause });

  it('queues a message typed in the conversation', async () => {
    const h = setup({ chatSteer: false, itemSteer: true });
    await h.context.journalRouteTextToSession(h.session, 'also check the tests', { causes: userCause });
    expect(h.stdinWrite).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toHaveLength(1);
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledTimes(1);
  });

  it('writes an item reply into the running turn, with a lifecycle uuid', () => {
    const h = setup({ chatSteer: false, itemSteer: true });
    expect(h.context.trySteerEntry(h.session, entry('Yes, ship it', itemReply))).toBe(true);
    expect(h.stdinWrite).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.stdinWrite.mock.calls[0][0]).uuid).toBe('steer-uuid-1');
    expect(h.session.currentTurn.causes.map(c => c.kind)).toContain('item_reply');
  });

  it('writes a one-tap answer into the running turn', () => {
    const h = setup({ chatSteer: false, itemSteer: true });
    expect(h.context.trySteerEntry(h.session, entry('tapped "Merge"', itemTap))).toBe(true);
    expect(h.stdinWrite).toHaveBeenCalledTimes(1);
  });

  it('keeps an item reply queued behind a typed message already waiting', () => {
    const h = setup({ chatSteer: false, itemSteer: true });
    h.session.queuedMessages = [entry('typed first', userCause)];
    expect(h.context.trySteerEntry(h.session, entry('Yes', itemReply))).toBe(false);
    expect(h.stdinWrite).not.toHaveBeenCalled();
  });

  it('does not send a queue mixing typed and item messages when the turn opens', () => {
    const h = setup({ session: { _turnInitSeen: false }, chatSteer: false, itemSteer: true });
    h.session.queuedMessages = [entry('typed', userCause), entry('Yes', itemReply)];
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(h.context.handleBusyQueueMagicWord).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toHaveLength(2);
  });

  it('tells the journal an item reply was taken in once the CLI starts it, not before', () => {
    const h = setup({ chatSteer: false, itemSteer: true });
    const reply = Object.assign(entry('Yes, ship it', itemReply), { steerSource: { item_id: 'it_1', comment_id: 'cm_1' } });
    expect(h.context.trySteerEntry(h.session, reply)).toBe(true);
    expect(h.context.journalPublisher.itemTaken).not.toHaveBeenCalled();
    h.context.handleClaudeEvent(h.session, lifecycle('started'));
    expect(h.context.journalPublisher.itemTaken).toHaveBeenCalledWith('convo', 'it_1', 'cm_1');
  });

  it('says nothing to the journal for a steered typed message', () => {
    const h = setup();
    expect(h.context.trySteerEntry(h.session, entry('typed', userCause))).toBe(true);
    h.context.handleClaudeEvent(h.session, lifecycle('started'));
    expect(h.context.journalPublisher.itemTaken).not.toHaveBeenCalled();
  });

  it('keeps a queued item reply marked noSteer (attachments, handover) queued when the turn opens', () => {
    const h = setup({ session: { _turnInitSeen: false }, chatSteer: false, itemSteer: true });
    h.session.queuedMessages = [Object.assign(entry('see attached', itemReply), { noSteer: true })];
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(h.context.handleBusyQueueMagicWord).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toHaveLength(1);
  });

  it('keeps noSteer on a steered item turn that goes back on the queue', () => {
    const h = setup({ chatSteer: false, itemSteer: true });
    const attached = Object.assign(entry('see attached', itemReply), { noSteer: true, steerSource: { item_id: 'it_1', comment_id: 'cm_1' } });
    h.context.requeueSteeredMessages(h.session, [{ at: 1, historyText: 'see attached', queuedEntries: [attached] }]);
    expect(h.session.queuedMessages).toHaveLength(1);
    expect(h.session.queuedMessages[0].noSteer).toBe(true);
    expect(h.context.claudeSteerEligible(h.session, h.session.queuedMessages)).toBe(false);
  });

  it('does not tell the journal about an item reply settled without a start', () => {
    const h = setup({ chatSteer: false, itemSteer: true });
    const reply = Object.assign(entry('Yes', itemReply), { steerSource: { item_id: 'it_1', comment_id: 'cm_1' } });
    h.context.settleDroppedSteers(h.session, [{ historyText: 'Yes', queuedEntries: [reply] }]);
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledWith(h.session, 'Yes', null);
    expect(h.context.journalPublisher.itemTaken).not.toHaveBeenCalled();
  });

  it('sends an item reply past a reminder and a room update already waiting, which stay queued', () => {
    const h = setup({ chatSteer: false, itemSteer: true });
    const reminder = markBridgeOrigin(entry('reminder text', [{ kind: 'reminder', ref: 'r', at: 1 }]));
    const room = markBridgeOrigin(entry('room update', [{ kind: 'room_message', ref: 'room', at: 1 }]));
    h.session.queuedMessages = [reminder, room];
    expect(h.context.trySteerEntry(h.session, entry('Yes', itemReply))).toBe(true);
    expect(h.stdinWrite).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.stdinWrite.mock.calls[0][0]).message.content[0].text).toBe('Yes');
    expect(h.session.queuedMessages).toEqual([reminder, room]);
  });

  it('logs why an item reply had to wait', () => {
    const h = setup({ chatSteer: false, itemSteer: true });
    const log = vi.fn();
    h.context.console.log = log;
    h.session.queuedMessages = [entry('typed first', userCause)];
    const reply = Object.assign(entry('Yes', itemReply), { steerSource: { item_id: 'it_1', comment_id: 'cm_1' } });
    expect(h.context.trySteerEntry(h.session, reply)).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('queue-not-empty'));
  });

  it('item switch off: item replies queue too', () => {
    const h = setup({ chatSteer: true, itemSteer: false });
    expect(h.context.claudeSteerEligible(h.session, [entry('Yes', itemReply)])).toBe(false);
    expect(h.context.claudeSteerEligible(h.session, [entry('typed', userCause)])).toBe(true);
  });
});

describe('result handling with a steered message', () => {
  it('folded (started before result): normal turn end, queue flushed', () => {
    const h = setup({ session: { queuedMessages: [[{ type: 'text', text: 'q' }]] } });
    h.context.sendToSession(h.session, [{ type: 'text', text: 'steer' }]);
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.context.handleClaudeEvent(h.session, lifecycle('started'));
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(false);
    expect(h.context.flushPendingSessionQueue).toHaveBeenCalledTimes(1);
    expect(h.context.journalSessionState).toHaveBeenCalledWith(h.session, 'waiting');
    expect(h.session._steered).toBeNull();
  });

  it('next-turn case: holds busy through the steered turn, then ends normally', () => {
    vi.useFakeTimers();
    const h = setup({ session: { queuedMessages: [[{ type: 'text', text: 'q' }]] } });
    h.context.sendToSession(h.session, [{ type: 'text', text: 'steer' }]);
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.context.handleClaudeEvent(h.session, result('first reply'));
    expect(h.context.flushResponse).toHaveBeenCalledTimes(1);
    expect(h.session.busy).toBe(true);
    expect(h.session.responseBuffer).toBe('');
    expect(h.session.toolCalls).toEqual([]);
    expect(h.context.flushPendingSessionQueue).not.toHaveBeenCalled();
    expect(h.context.dispatchDeferredCommand).not.toHaveBeenCalled();
    expect(h.context.maybeFlushRoomDelivery).not.toHaveBeenCalled();
    expect(h.context.journalSessionState).not.toHaveBeenCalledWith(h.session, 'waiting');
    // Turn 1's marker is never cleared during the hold, so it still covers the held turn.
    expect(h.context.inflightMarker.noteTurnEnd).not.toHaveBeenCalled();
    expect(h.session._steerHold).toBeTruthy();

    expect(h.context.commitDispatchedUserTurn).not.toHaveBeenCalled();
    h.context.handleClaudeEvent(h.session, lifecycle('started'));
    expect(h.session._steerHold).toBeNull();
    // Committed after the first reply was flushed: history order matches the model's.
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledTimes(1);
    expect(h.context.flushResponse.mock.invocationCallOrder[0])
      .toBeLessThan(h.context.commitDispatchedUserTurn.mock.invocationCallOrder[0]);
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(h.session._turnInitSeen).toBe(true);
    h.context.handleClaudeEvent(h.session, lifecycle('completed'));
    h.context.handleClaudeEvent(h.session, result('second reply'));
    expect(h.session.busy).toBe(false);
    expect(h.context.flushPendingSessionQueue).toHaveBeenCalledTimes(1);
    expect(h.context.journalSessionState).toHaveBeenCalledWith(h.session, 'waiting');

    vi.advanceTimersByTime(steer.STEER_HOLD_BACKSTOP_MS * 2);
    expect(h.context.flushPendingSessionQueue).toHaveBeenCalledTimes(1);
  });

  it('a written entry with no event of its own holds once this process has shown lifecycle support', () => {
    vi.useFakeTimers();
    const h = setup();
    h.context.handleClaudeEvent(h.session, lifecycle('completed', 'some-other-command'));
    h.context.sendToSession(h.session, [{ type: 'text', text: 'steer' }]);
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(true);
  });

  it('older CLI (no lifecycle events ever): no hold, history committed, steering off for the process', () => {
    vi.useFakeTimers();
    const h = setup({ session: { queuedMessages: [[{ type: 'text', text: 'q' }]] } });
    h.context.sendToSession(h.session, [{ type: 'text', text: 'steer' }]);
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(false);
    expect(h.context.flushPendingSessionQueue).toHaveBeenCalledTimes(1);
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledWith(h.session, 'steer', null);
    expect(h.session._steerLifecycleUnsupported).toBe(true);
    expect(steer.canSteerClaude({ ...h.session, busy: true, queuedMessages: null }, { enabled: true, origin: 'user', text: 'x' }))
      .toEqual({ ok: false, reason: 'no-lifecycle' });
  });

  it('backstop: nothing starts, so busy is released and the queue flushed', () => {
    vi.useFakeTimers();
    const h = setup({ session: { queuedMessages: [[{ type: 'text', text: 'q' }]] } });
    h.context.sendToSession(h.session, [{ type: 'text', text: 'steer' }]);
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(true);
    vi.advanceTimersByTime(steer.STEER_HOLD_BACKSTOP_MS);
    expect(h.session.busy).toBe(false);
    expect(h.context.flushPendingSessionQueue).toHaveBeenCalledTimes(1);
    expect(h.context.journalSessionState).toHaveBeenCalledWith(h.session, 'waiting');
    expect(h.context.inflightMarker.noteTurnEnd).toHaveBeenCalled();
    expect(h.session._steered).toBeNull();
  });

  it('a second result while still holding (no init/started) ends the turn instead of holding again', () => {
    vi.useFakeTimers();
    const h = setup();
    h.context.sendToSession(h.session, [{ type: 'text', text: 'steer' }]);
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(true);
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(false);
    expect(h.session._steerHold).toBeNull();
  });

  it('an interrupted turn still holds, and the turn-end clears the pending interrupt', () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const h = setup();
    h.context.sendToSession(h.session, [{ type: 'text', text: 'steer' }]);
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.session.pendingInterrupt = { cancel };
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(h.session.pendingInterrupt).toBeNull();
  });

  it('a backstop is a no-op once the session is gone', () => {
    vi.useFakeTimers();
    const h = setup();
    h.context.sendToSession(h.session, [{ type: 'text', text: 'steer' }]);
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.context.handleClaudeEvent(h.session, result());
    h.session.alive = false;
    vi.advanceTimersByTime(steer.STEER_HOLD_BACKSTOP_MS);
    expect(h.context.flushPendingSessionQueue).not.toHaveBeenCalled();
  });

  it('command_lifecycle for an unknown uuid is ignored and never mirrored as output', () => {
    const h = setup();
    h.context.handleClaudeEvent(h.session, lifecycle('started', 'not-ours'));
    expect(h.session._steered ?? null).toBeNull();
    expect(h.context.flushResponse).not.toHaveBeenCalled();
    expect(h.context.journalPublishUserItem).not.toHaveBeenCalled();
    expect(h.session.busy).toBe(true);
    expect(h.session.responseBuffer).toBe('partial reply');
  });
});

describe('review follow-ups', () => {
  const planResult = () => ({
    ...result('Here is my plan'),
    permission_denials: [{ tool_name: 'ExitPlanMode', tool_use_id: 'plan-1', tool_input: { plan: 'do it' } }],
  });

  it('a plan the turn ended on is superseded during a hold: no card, no build state, one notice', () => {
    vi.useFakeTimers();
    const h = setup();
    h.session.sendCallback = vi.fn();
    h.session.claudeSessionId = 'sid';
    h.session.pendingPlanDenialId = 'plan-1';
    h.context.sendToSession(h.session, [{ type: 'text', text: 'actually, smaller scope' }]);
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.context.handleClaudeEvent(h.session, planResult());
    expect(h.session.busy).toBe(true);
    expect(h.session.pendingPlan ?? null).toBeNull();
    expect(h.session.pendingPlanDenialId).toBeNull();
    expect(h.context.planItems.opened).not.toHaveBeenCalled();
    expect(h.session.sendCallback).not.toHaveBeenCalled();
    expect(h.context.journalPublishNotice).toHaveBeenCalledWith('convo', steer.STEER_PROMPT_SUPERSEDED_NOTICE);
  });

  it('the same plan result without a hold still posts the card', () => {
    const h = setup();
    h.session.sendCallback = vi.fn();
    h.context.handleClaudeEvent(h.session, planResult());
    expect(h.session.busy).toBe(false);
    expect(h.session.pendingPlan).toBe('do it');
    expect(h.session.sendCallback).toHaveBeenCalledWith('--- Plan Ready ---\n\ndo it\n\nReply "build" to execute, or send feedback.');
    expect(h.context.planItems.opened).toHaveBeenCalledTimes(1);
    expect(h.context.journalPublishNotice).not.toHaveBeenCalledWith('convo', steer.STEER_PROMPT_SUPERSEDED_NOTICE);
  });

  it('redacts a complete plan before the preview cap and tracker copy', () => {
    const h = setup();
    h.session.sendCallback = vi.fn();
    const event = planResult();
    event.permission_denials[0].tool_input.plan = 'token="' + 'fixture-data\n'.repeat(90) + '"';
    h.context.handleClaudeEvent(h.session, event);
    expect(h.session.sendCallback.mock.calls[0][0]).not.toContain('fixture-data');
    expect(h.context.planItems.opened.mock.calls[0][1]).not.toContain('fixture-data');
    expect(h.session.pendingPlan).toContain('fixture-data');
  });

  it('a question the turn ended on is superseded during a hold, and its reply text still flushes', () => {
    vi.useFakeTimers();
    const h = setup();
    h.context.sendToSession(h.session, [{ type: 'text', text: 'never mind, use the default' }]);
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.session.waitingForAnswer = 'text-reply';
    h.session.pendingQuestions = [{ question: 'Which one?' }];
    h.session.questionPromptIds = ['question-card'];
    h.session.questionPromptCards = new Map([['question-card', { seq: 42, superseded: false }]]);
    h.context.handleClaudeEvent(h.session, result('Which one?'));
    expect(h.session.busy).toBe(true);
    expect(h.session.waitingForAnswer).toBeNull();
    expect(h.session.pendingQuestions).toBeNull();
    expect(h.session.questionPromptIds).toEqual([]);
    expect(h.context.journalPublisher.publishPromptReply).toHaveBeenCalledWith('convo', {
      target_seq: 42, choice: null, text: steer.STEER_PROMPT_SUPERSEDED_NOTICE,
    });
    expect(h.context.emitRelease).not.toHaveBeenCalled();
    expect(h.context.flushResponse).toHaveBeenCalledTimes(1);
    expect(h.context.journalPublishNotice).toHaveBeenCalledWith('convo', steer.STEER_PROMPT_SUPERSEDED_NOTICE);
  });

  it('an async stdin write error puts the message back on the queue with a card', () => {
    const h = setup();
    expect(h.context.sendToSession(h.session, [{ type: 'text', text: 'steer me' }])).toBe(true);
    const callback = h.stdinWrite.mock.calls[0][1];
    callback(new Error('write EPIPE'));
    expect(h.session.queuedMessages).toHaveLength(1);
    expect(h.session.queuedMessages[0][0].text).toBe('steer me');
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledTimes(1);
    expect(h.session._steered.size).toBe(0);
    // Still busy, so the turn-end flush delivers it; no history yet.
    expect(h.context.flushPendingSessionQueue).not.toHaveBeenCalled();
    expect(h.context.commitDispatchedUserTurn).not.toHaveBeenCalled();
  });

  it('a write callback error after the CLI acknowledged the message does nothing', () => {
    const h = setup();
    h.context.sendToSession(h.session, [{ type: 'text', text: 'steer me' }]);
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.stdinWrite.mock.calls[0][1](new Error('late'));
    expect(h.session.queuedMessages).toBeNull();
  });

  it('a restart kill (queue carries over) requeues unstarted steers once; started ones are not resent', () => {
    const h = setup();
    h.context.sendToSession(h.session, [{ type: 'text', text: 'first' }]);
    h.context.sendToSession(h.session, [{ type: 'text', text: 'second' }]);
    h.context.handleClaudeEvent(h.session, lifecycle('started', 'steer-uuid-1'));
    h.context.handleClaudeEvent(h.session, lifecycle('queued', 'steer-uuid-2'));
    h.context.killSession(h.session, 'SIGTERM', { preserveQueue: true });
    expect(h.session.queuedMessages.map(m => m[0].text)).toEqual(['second']);
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledTimes(1);
    // Only the started one reached history; the requeued one commits when its flush sends it.
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledTimes(1);
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledWith(h.session, 'first', null);
    expect(h.session._steered).toBeNull();
    h.context.killSession(h.session, 'SIGTERM', { preserveQueue: true });
    expect(h.session.queuedMessages).toHaveLength(1);
  });

  it('system/init during a hold marks the steer started, so the next result does not hold again', () => {
    vi.useFakeTimers();
    const h = setup();
    h.context.sendToSession(h.session, [{ type: 'text', text: 'steer' }]);
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(true);
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledWith(h.session, 'steer', null);
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(false);
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledTimes(1);
  });

  it('a parked restart notice does not block steering', () => {
    const h = setup({ session: { _deferredControls: { restart_notice: { id: 'n' } } } });
    expect(steer.canSteerClaude(h.session, { enabled: true, origin: 'user', text: 'hi' })).toEqual({ ok: true });
  });
});

describe('second review: settling, cancellation, order, teardown', () => {
  const steerQueued = (h, text, n) => {
    h.context.sendToSession(h.session, [{ type: 'text', text }]);
    h.context.handleClaudeEvent(h.session, lifecycle('queued', `steer-uuid-${n}`));
  };

  it('backstop with the process alive: history committed, nothing requeued', () => {
    vi.useFakeTimers();
    const h = setup();
    steerQueued(h, 'steer', 1);
    h.context.handleClaudeEvent(h.session, result());
    vi.advanceTimersByTime(steer.STEER_HOLD_BACKSTOP_MS);
    expect(h.session.busy).toBe(false);
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledWith(h.session, 'steer', null);
    expect(h.session.queuedMessages).toBeNull();
    expect(h.context.notifyQueuedMessage).not.toHaveBeenCalled();
  });

  it('second result during a hold with the process alive: history committed, nothing requeued', () => {
    vi.useFakeTimers();
    const h = setup();
    steerQueued(h, 'steer', 1);
    h.context.handleClaudeEvent(h.session, result());
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(false);
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledTimes(1);
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledWith(h.session, 'steer', null);
    expect(h.context.notifyQueuedMessage).not.toHaveBeenCalled();
  });

  it('interrupt wedge (process alive): the CLI keeps the message, so history only', () => {
    const h = setup();
    steerQueued(h, 'steer', 1);
    h.context.releaseSteersToCli(h.session);
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledWith(h.session, 'steer', null);
    expect(h.session.queuedMessages).toBeNull();
    expect(h.session._steered).toBeNull();
    expect(sourceOf('printModeInterrupt')).toMatch(/session\.busy = false;\s*\n\s*releaseSteersToCli\(session\);/);
  });

  it('fatal resume failure: entries stay for the exit path (process is going away)', () => {
    vi.useFakeTimers();
    const h = setup();
    steerQueued(h, 'steer', 1);
    h.context.handleClaudeEvent(h.session, { type: 'result', is_error: true, errors: ['No conversation found with session ID x'] });
    expect(h.session.busy).toBe(false);
    expect(h.session._steered.get('steer-uuid-1').state).toBe('queued');
    expect(h.context.commitDispatchedUserTurn).not.toHaveBeenCalled();
    // Process gone and queue carried (restart path): requeued.
    h.context.killSession(h.session, 'SIGTERM', { preserveQueue: true });
    expect(h.session.queuedMessages.map(m => m[0].text)).toEqual(['steer']);
  });

  it('cancelled before starting: requeued (busy, so the turn end delivers it)', () => {
    const h = setup();
    steerQueued(h, 'steer', 1);
    h.context.handleClaudeEvent(h.session, lifecycle('cancelled'));
    expect(h.session.queuedMessages.map(m => m[0].text)).toEqual(['steer']);
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledTimes(1);
    expect(h.context.flushPendingSessionQueue).not.toHaveBeenCalled();
    expect(h.session._steered.size).toBe(0);
    expect(steer.steerPendingTurn(h.session)).toBe(false);
  });

  it('cancelled while held: the hold is released at once and the requeued message flushed', () => {
    vi.useFakeTimers();
    const h = setup();
    steerQueued(h, 'steer', 1);
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(true);
    h.context.handleClaudeEvent(h.session, lifecycle('cancelled'));
    expect(h.session.busy).toBe(false);
    expect(h.session._steerHold ?? null).toBeNull();
    expect(h.context.flushPendingSessionQueue).toHaveBeenCalledTimes(1);
    expect(h.session.queuedMessages.map(m => m[0].text)).toEqual(['steer']);
  });

  it('cancelled after it started: nothing resent (the model saw it)', () => {
    const h = setup();
    steerQueued(h, 'steer', 1);
    h.context.handleClaudeEvent(h.session, lifecycle('started'));
    h.context.handleClaudeEvent(h.session, lifecycle('cancelled'));
    expect(h.session.queuedMessages).toBeNull();
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledTimes(1);
  });

  it('cancelled with no live session to take it: a not-delivered notice', () => {
    const h = setup();
    steerQueued(h, 'steer', 1);
    h.session.alive = false;
    h.context.handleClaudeEvent(h.session, lifecycle('cancelled'));
    expect(h.session.queuedMessages).toBeNull();
    expect(h.context.journalPublishNotice).toHaveBeenCalledWith('convo', expect.stringContaining('could not be queued again'));
  });

  it('requeued steers go in original order, after a leading /compact, ahead of later messages, cards in lockstep', () => {
    const h = setup();
    let n = 0;
    h.context.notifyQueuedMessage = vi.fn((session) => {
      session.queueNotifications.push({ id: `card-${++n}` });
      return Promise.resolve();
    });
    steerQueued(h, 'older steer', 1);
    steerQueued(h, 'newer steer', 2);
    h.session.queuedMessages = [[{ type: 'text', text: '/compact' }], [{ type: 'text', text: 'typed later' }]];
    h.session.queueNotifications = [{ id: 'compact-card' }, { id: 'later-card' }];
    h.context.killSession(h.session, 'SIGTERM', { preserveQueue: true });
    expect(h.session.queuedMessages.map(m => m[0].text)).toEqual(['/compact', 'older steer', 'newer steer', 'typed later']);
    expect(h.session.queueNotifications.map(c => c.id)).toEqual(['compact-card', 'card-1', 'card-2', 'later-card']);
  });

  it('a requeue whose card did not reserve its slot synchronously stays at the end', () => {
    const h = setup();
    h.context.notifyQueuedMessage = vi.fn(() => Promise.resolve());
    steerQueued(h, 'steer', 1);
    h.session.queuedMessages = [[{ type: 'text', text: 'typed later' }]];
    h.session.queueNotifications = [{ id: 'later-card' }];
    h.context.killSession(h.session, 'SIGTERM', { preserveQueue: true });
    expect(h.session.queuedMessages.map(m => m[0].text)).toEqual(['typed later', 'steer']);
  });

  it('/stop, idle reap and shutdown kills (no carry-over) post no queued card', () => {
    const h = setup();
    steerQueued(h, 'steer', 1);
    h.context.killSession(h.session);
    expect(h.context.notifyQueuedMessage).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toBeNull();
    expect(h.session._steered).toBeNull();
    expect(h.context.journalPublishNotice).toHaveBeenCalledWith('convo',
      "⚠️ Couldn't deliver your queued message — the session ended before it was sent.");
  });

  it('the exit handler requeues only in its auto-restart branch, before the queue is copied', () => {
    const close = source.indexOf("proc.on('close', (exitCode) => {");
    const branch = source.indexOf('} else if (shouldAutoRestart(exitCode, session, shuttingDown)) {', close);
    const requeue = source.indexOf('requeueSteeredMessages(session, orphanSteers);', close);
    const copy = source.indexOf('restarted.queuedMessages = session.queuedMessages;', close);
    expect(close).toBeGreaterThan(0);
    expect(requeue).toBeGreaterThan(branch);
    expect(copy).toBeGreaterThan(requeue);
    expect(source.slice(close, branch)).not.toContain('requeueSteeredMessages(');
    expect(source.slice(close, branch)).toContain('notifyFinalUndeliveredQueue(session, orphanSteers);');
    expect(source.slice(close, branch)).toContain('!shouldAutoRestart(exitCode, session, shuttingDown)');
  });

  it('init during a hold marks only the oldest waiting steer started; the next one holds the next result', () => {
    vi.useFakeTimers();
    const h = setup();
    steerQueued(h, 'first', 1);
    steerQueued(h, 'second', 2);
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(true);
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledTimes(1);
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledWith(h.session, 'first', null);
    expect(h.session._steered.get('steer-uuid-2').state).toBe('queued');
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(true);
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(h.context.commitDispatchedUserTurn).toHaveBeenLastCalledWith(h.session, 'second', null);
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(false);
  });
});

describe('print interrupt acknowledgment wiring', () => {
  const ack = (handle) => ({ type: 'control_response', response: { request_id: handle.requestId, subtype: 'success' } });

  it('consumes only the pending request acknowledgment and waits 60s from it', async () => {
    vi.useFakeTimers();
    const h = setup();
    await h.context.printModeInterrupt(h.session, h.ctxObj.sendReply);
    const handle = h.session.pendingInterrupt;
    h.context.handleClaudeEvent(h.session, { type: 'control_response', request_id: 'unrelated' });
    expect(handle.acknowledged).toBe(false);
    vi.advanceTimersByTime(9000);
    h.context.handleClaudeEvent(h.session, ack(handle));
    expect(handle.acknowledged).toBe(true);
    vi.advanceTimersByTime(59999);
    expect(h.session.busy).toBe(true);
    vi.advanceTimersByTime(1);
    expect(h.session.busy).toBe(false);
    expect(h.session.pendingInterrupt).toBeNull();
    expect(h.replies.at(-1)).toContain('within 60s');
    expect(h.replies.at(-1)).toContain('/stop');
  });

  it('keeps the 10s fallback for an interrupt sent before init, even if init precedes the receipt', async () => {
    vi.useFakeTimers();
    const h = setup({ session: { _turnInitSeen: false } });
    await h.context.printModeInterrupt(h.session, h.ctxObj.sendReply);
    const handle = h.session.pendingInterrupt;
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    h.context.handleClaudeEvent(h.session, ack(handle));
    expect(handle.acknowledged).toBe(false);
    vi.advanceTimersByTime(10000);
    expect(h.session.busy).toBe(false);
    expect(h.replies.at(-1)).toContain('after 10s');
  });

  it.each([false, true])('a result cancels the interrupt timer (acked: %s)', async (acked) => {
    vi.useFakeTimers();
    const h = setup();
    await h.context.printModeInterrupt(h.session, h.ctxObj.sendReply);
    if (acked) h.context.handleClaudeEvent(h.session, ack(h.session.pendingInterrupt));
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.pendingInterrupt).toBeNull();
    h.session.busy = true;
    const replies = h.replies.length;
    vi.advanceTimersByTime(120000);
    expect(h.session.busy).toBe(true);
    expect(h.replies).toHaveLength(replies);
  });

  it.each([false, true])('an old timer cannot clear a newly dispatched turn (acked: %s)', async (acked) => {
    vi.useFakeTimers();
    const h = setup({ session: { turnGeneration: 1 } });
    await h.context.printModeInterrupt(h.session, h.ctxObj.sendReply);
    if (acked) h.context.handleClaudeEvent(h.session, ack(h.session.pendingInterrupt));
    // A prompt can clear busy without a result. Its reply starts new work.
    h.session.busy = false;
    expect(h.context.sendToSession(h.session, [{ type: 'text', text: 'continue' }])).toBe(true);
    expect(h.session.turnGeneration).toBe(2);
    h.context.journalSessionState.mockClear();
    vi.advanceTimersByTime(60000);
    expect(h.context.journalSessionState).not.toHaveBeenCalled();
    expect(h.session.busy).toBe(true);
    expect(h.session.pendingInterrupt).toBeNull();
    await h.context.printModeInterrupt(h.session, h.ctxObj.sendReply);
    expect(h.session.pendingInterrupt).not.toBeNull();
    h.context.clearPendingInterrupt(h.session);
  });

  it.each([false, true])('a busy flush keeps the generation so the armed timer still releases busy (acked: %s)', async (acked) => {
    vi.useFakeTimers();
    const h = setup({ session: { turnGeneration: 1 }, steerEnabled: false });
    await h.context.printModeInterrupt(h.session, h.ctxObj.sendReply);
    if (acked) h.context.handleClaudeEvent(h.session, ack(h.session.pendingInterrupt));
    // "Send now": a busy write into the same stuck turn, not a new turn.
    expect(h.session.busy).toBe(true);
    expect(h.context.sendToSession(h.session, [{ type: 'text', text: 'now' }])).toBe(true);
    expect(h.session.turnGeneration).toBe(1);
    vi.advanceTimersByTime(60000);
    expect(h.session.busy).toBe(false);
    expect(h.session.pendingInterrupt).toBeNull();
  });

  it('does not erase a newer interrupt handle when an old timer settles', async () => {
    vi.useFakeTimers();
    const h = setup({ session: { turnGeneration: 1 } });
    await h.context.printModeInterrupt(h.session, h.ctxObj.sendReply);
    const newer = { cancel: vi.fn() };
    h.session.pendingInterrupt = newer;
    h.context.bumpTurnGeneration(h.session);
    vi.advanceTimersByTime(10000);
    expect(h.session.pendingInterrupt).toBe(newer);
    expect(h.session.busy).toBe(true);
  });

  it('keeps steering in the same generation and advances a held follow-up turn', () => {
    vi.useFakeTimers();
    const h = setup({ session: { turnGeneration: 1 } });
    h.context.sendToSession(h.session, [{ type: 'text', text: 'follow up' }]);
    expect(h.session.turnGeneration).toBe(1);
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.turnGeneration).toBe(2);
    expect(h.session._turnInitSeen).toBe(false);
  });

  it('advances the generation before the direct approvePlanBuild write', async () => {
    const h = setup({ session: { busy: false, turnGeneration: 1, pendingPlanDenialId: 'plan-tool' } });
    h.context.writePromptAnswer = vi.fn((session) => {
      expect(session.busy).toBe(true);
      expect(session.turnGeneration).toBe(2);
      expect(session._turnInitSeen).toBe(false);
    });
    await h.context.approvePlanBuild(h.session, { sendReply: vi.fn() });
    expect(h.context.writePromptAnswer).toHaveBeenCalledTimes(1);
  });
});

describe('a message written into a turn the CLI started by itself', () => {
  // After a background task finishes, the CLI runs a turn nobody sent. The
  // bridge learns of it from system/init and keeps the session idle, so the
  // next message is written as if it began a turn. The CLI takes it into the
  // turn already running and reports no second init.
  const selfStartedTurn = () => {
    const h = setup({ session: { busy: false, currentTurn: null, _turnInitSeen: true } });
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(h.session.currentTurn).toBeTruthy();
    expect(h.session.busy).toBe(false);
    return h;
  };

  it('keeps the turn open for steering', () => {
    const h = selfStartedTurn();
    expect(h.context.sendToSession(h.session, [{ type: 'text', text: 'first reply' }])).toBe(true);
    expect(h.session.busy).toBe(true);
    expect(h.session._turnInitSeen).toBe(true);
    const entry = Object.assign(markJournalOrigin([{ type: 'text', text: 'second reply' }]), { cause: [{ kind: 'item_reply', ref: 'item:7@x', at: 1 }] });
    expect(h.context.claudeSteerEligible(h.session, [entry])).toBe(true);
  });

  it('still waits for init when the write itself begins the turn', () => {
    const h = setup({ session: { busy: false, currentTurn: null, _turnInitSeen: true } });
    h.context.sendToSession(h.session, [{ type: 'text', text: 'first reply' }]);
    expect(h.session._turnInitSeen).toBe(false);
  });
});

describe('queued messages when the turn opens', () => {
  const queuedEntry = (text, cause) => Object.assign(markJournalOrigin([{ type: 'text', text }]), { cause });

  it('a reply queued before init goes into the turn once the CLI opens it', async () => {
    const h = setup({ session: { _turnInitSeen: false } });
    h.session.queuedMessages = [queuedEntry('Close as decided', [{ kind: 'item_tap', ref: 'item:3279@x', at: 1 }])];
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(h.context.handleBusyQueueMagicWord).toHaveBeenCalledWith(h.session, 'send', expect.any(Object));
    await vi.waitFor(() => expect(h.stdinWrite).toHaveBeenCalledTimes(1));
    expect(JSON.parse(h.stdinWrite.mock.calls[0][0]).uuid).toBe('steer-uuid-1');
    expect(h.session.queuedMessages).toBeNull();
    expect(h.session.currentTurn.causes.map(c => c.kind)).toContain('item_tap');
  });

  it('a queue holding a bridge-made turn stays queued, in order', () => {
    const h = setup({ session: { _turnInitSeen: false } });
    const queue = [queuedEntry('Handover done', reminderCause), queuedEntry('Toss', userCause)];
    h.session.queuedMessages = queue;
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(h.context.handleBusyQueueMagicWord).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toBe(queue);
    expect(h.stdinWrite).not.toHaveBeenCalled();
  });

  it('a queue whose front message is held for editing stays queued, with no reply', () => {
    const h = setup({ session: { _turnInitSeen: false } });
    h.session.queuedMessages = [queuedEntry('Toss', userCause)];
    h.context.pendingFlushBatch = () => [];
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(h.context.handleBusyQueueMagicWord).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toHaveLength(1);
  });

  it('a queued command stays queued', () => {
    const h = setup({ session: { _turnInitSeen: false } });
    h.session.queuedMessages = [queuedEntry('/compact', userCause)];
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(h.context.handleBusyQueueMagicWord).not.toHaveBeenCalled();
  });

  it('flag off: the queue waits for the turn end as before', () => {
    const h = setup({ session: { _turnInitSeen: false }, steerEnabled: false });
    h.session.queuedMessages = [queuedEntry('Toss', userCause)];
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(h.context.handleBusyQueueMagicWord).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toHaveLength(1);
  });
});

describe('media steering', () => {
  const imageBlocks = (caption) => [
    ...(caption ? [{ type: 'text', text: caption }] : []),
    { type: 'text', text: 'Image saved to /tmp/pic.png' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
  ];
  const media = (opts = {}) => ({ blocks: imageBlocks(opts.caption), mirrorToJournal: false, preview: 'pic.png', fullText: 'pic.png', cause: userCause, ...opts.rest });
  const written = (h) => JSON.parse(h.stdinWrite.mock.calls[0][0]);

  it('steers a bare image into the running turn, posts the notice, keeps the file', async () => {
    const h = setup();
    const cleanup = vi.fn();
    await h.context.journalQueueMedia(h.session, { ...media(), cleanup });
    expect(h.session.queuedMessages).toBeNull();
    expect(written(h).message.content).toEqual(imageBlocks());
    expect(h.replies).toEqual([steer.STEER_NOTICE]);
    expect(h.context.notifyQueuedMessage).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('steers an image with a caption', async () => {
    const h = setup();
    await h.context.journalQueueMedia(h.session, media({ caption: 'what is this?' }));
    expect(written(h).message.content[0]).toEqual({ type: 'text', text: 'what is this?' });
    expect(h.replies).toEqual([steer.STEER_NOTICE]);
  });

  it('queues an image whose caption is a command or magic word', async () => {
    for (const caption of ['/compact', '!esc', 'send']) {
      const h = setup();
      await h.context.journalQueueMedia(h.session, media({ caption }));
      expect(h.stdinWrite).not.toHaveBeenCalled();
      expect(h.session.queuedMessages).toHaveLength(1);
      expect(h.session.queuedMessages[0].queuedMedia).toBe(true);
    }
  });

  it('queues bridge-origin media and tracker-reply media', async () => {
    const h = setup();
    await h.context.journalQueueMedia(h.session, media({ rest: { bridgeOrigin: true } }));
    await h.context.journalQueueMedia(h.session, media({ rest: { source: { item_id: 'i', comment_id: 'c' } } }));
    expect(h.stdinWrite).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toHaveLength(2);
  });

  it('queues media unchanged, cleanup attached, when steering is refused', async () => {
    const h = setup({ session: { pendingInterrupt: { id: 1 } } });
    const cleanup = vi.fn();
    await h.context.journalQueueMedia(h.session, { ...media(), cleanup });
    expect(h.stdinWrite).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toHaveLength(1);
    expect(h.session.queuedMessages[0]).toEqual(imageBlocks());
    expect(queuedCleanupOf(h.session.queuedMessages[0])).toBe(cleanup);
    expect(h.replies).toEqual([]);
  });

  it('a queued user media entry no longer blocks later text from steering', () => {
    const queuedImage = Object.assign(tagCauses(markJournalOrigin(imageBlocks()), userCause), {});
    Object.defineProperty(queuedImage, 'queuedMedia', { value: true });
    const h = setup({ session: { queuedMessages: [queuedImage] } });
    const text = tagCauses(markJournalOrigin([{ type: 'text', text: 'also this' }]), userCause);
    expect(h.context.trySteerEntry(h.session, text)).toBe(true);
    expect(h.session.queuedMessages).toEqual([queuedImage]);
  });

  it('a requeued cancelled media steer keeps its media flag, cleanup and no edit mode', () => {
    const h = setup();
    const cleanup = vi.fn();
    const entry = tagCauses(markJournalOrigin(imageBlocks('look')), userCause);
    Object.defineProperty(entry, 'queuedMedia', { value: true });
    attachQueuedCleanup(entry, cleanup);
    expect(h.context.trySteerEntry(h.session, entry)).toBe(true);
    h.context.applySteerLifecycle(h.session, lifecycle('cancelled'), { onCancelled: (e) => h.context.requeueCancelledSteer(h.session, e) });
    const requeued = h.session.queuedMessages[0];
    expect(requeued.queuedMedia).toBe(true);
    expect(queuedCleanupOf(requeued)).toBe(cleanup);
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledWith(h.session, expect.stringContaining('look'), expect.objectContaining({ editMode: null }));
  });
});

// Codex app-server sessions steer natively (codex.steer -> turn/steer), which
// confirms asynchronously: flushQueue answers 'deferred' and a refused steer
// comes back to the queue with the card it never got.
describe('auto-steer into a running Codex app-server turn', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  function makeCodex(overrides = {}) {
    return {
      transport: 'app-server', alive: true, busy: true, turnId: 'turn-1',
      operation: { kind: 'turn', cancelled: false }, guestActive: false, steerUncertain: false,
      steer: vi.fn(async () => true), interrupt: vi.fn(() => true),
      ...overrides,
    };
  }
  function codexSetup({ codex = {}, session = {}, steerEnabled = true } = {}) {
    const h = setup({ steerEnabled, session: { agent: 'codex', proc: null, codex: makeCodex(codex), ...session } });
    // The real card writer, so slot reservation and lockstep are exercised.
    h.queueRelease = { noteQueued: vi.fn() };
    h.context.journalInputConsumer.queueRelease = h.queueRelease;
    h.session.sendButtonMessage = vi.fn(async () => '$card');
    h.context.notifyQueuedMessage = vi.fn(realNotifyQueuedMessage);
    h.context.QUEUE_EDIT_HOLD_MS = 30_000;
    return h;
  }
  const userEntry = (text = 'also check the tests') => Object.assign(markJournalOrigin([{ type: 'text', text }]), { cause: userCause });

  it('steers typed text through codex.steer, posts the steer notice and no queue card', async () => {
    const h = codexSetup();
    await h.context.journalRouteTextToSession(h.session, 'also check the tests', { causes: userCause });
    expect(h.session.codex.steer).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: 'also check the tests' }]);
    expect(h.replies).toEqual([steer.STEER_NOTICE]);
    expect(h.context.notifyQueuedMessage).not.toHaveBeenCalled();
    expect(h.session.codex.interrupt).not.toHaveBeenCalled();
    await settle();
    expect(h.session._codexSteerPending).toBe(false);
    expect(h.session.queuedMessages).toBeNull();
    expect(h.session.queueNotifications).toEqual([]);
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledWith(h.session, 'also check the tests', null);
  });

  it('steers the user\'s media through codex.steer', async () => {
    const h = codexSetup();
    const blocks = [{ type: 'text', text: 'what is this?' }, { type: 'text', text: '[file: /tmp/a.png]' }];
    await h.context.journalQueueMedia(h.session, { blocks, mirrorToJournal: false, preview: '📎 a.png', fullText: 'what is this?', cause: userCause });
    // Merged into one text block, exactly as a Send tap would send them.
    expect(h.session.codex.steer).toHaveBeenCalledExactlyOnceWith([{ type: 'text', text: 'what is this?\n[file: /tmp/a.png]' }]);
    expect(h.replies).toEqual([steer.STEER_NOTICE]);
    expect(h.context.notifyQueuedMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['exec transport', { codex: { transport: 'exec' } }],
    ['guest turn', { codex: { guestActive: true } }],
    ['setting off', { steerEnabled: false }],
  ])('queues with a card on a %s, as before', async (_label, options) => {
    const h = codexSetup(options);
    await h.context.journalRouteTextToSession(h.session, 'wait for this', { causes: userCause });
    expect(h.session.codex.steer).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toHaveLength(1);
    expect(h.session.queueNotifications).toHaveLength(1);
    expect(h.context.notifyQueuedMessage).toHaveBeenCalledTimes(1);
    expect(h.replies).not.toContain(steer.STEER_NOTICE);
  });

  it.each([
    ['pre-turn', { codex: { turnId: null } }],
    ['not-a-turn', { codex: { operation: { kind: 'compact', cancelled: false } } }],
    ['steer-pending', { session: { _codexSteerPending: { queued: [] } } }],
    ['steer-uncertain', { session: { _codexUncertainSteer: true } }],
    ['interrupt-pending', { session: { _codexInterrupted: true } }],
    ['deferred-command', { session: { _deferredCommandText: '!restart' } }],
    ['restart-pending', { session: { _selfRestartPending: true } }],
    ['awaiting-answer', { session: { codexPrompts: { active: { kind: 'approval' } } } }],
    ['awaiting-answer', { session: { codexPrompts: { active: { kind: 'async-question' } } } }],
    ['foreign-turn', { session: { foreignTurn: true } }],
    ['queue-not-empty', { session: { queuedMessages: [userEntry('earlier')], queueNotifications: [{}] } }],
  ])('refuses %s and leaves the message for the queue', (reason, options) => {
    const h = codexSetup(options);
    const log = vi.fn();
    h.context.console.log = log;
    const before = h.session.queuedMessages?.length ?? 0;
    expect(h.context.trySteerEntry(h.session, userEntry())).toBe(false);
    expect(log).toHaveBeenCalledExactlyOnceWith(`[steer] not steered, room room: ${reason}`);
    expect(h.session.codex.steer).not.toHaveBeenCalled();
    expect(h.session.queuedMessages?.length ?? 0).toBe(before);
  });

  it('refuses commands and other people\'s turns by cause', () => {
    const h = codexSetup();
    expect(h.context.trySteerEntry(h.session, userEntry('/compact'))).toBe(false);
    expect(h.context.trySteerEntry(h.session, userEntry('!restart'))).toBe(false);
    expect(h.context.trySteerEntry(h.session, Object.assign(markJournalOrigin([{ type: 'text', text: 'hi' }]), { cause: reminderCause }))).toBe(false);
    expect(h.session.codex.steer).not.toHaveBeenCalled();
  });

  it.each([
    ['refused', (settle) => settle.resolve(false), false, 'Codex could not steer this turn. Your messages are still queued for its end.'],
    ['unconfirmed', (settle) => settle.reject(new Error('connection lost')), true, 'Could not confirm Codex delivery. Messages retained; check before resending.'],
  ])('a %s steer comes back to the queue with its own card, nothing lost', async (_label, finish, uncertain, notice) => {
    const pending = {};
    const steerCall = new Promise((resolve, reject) => Object.assign(pending, { resolve, reject }));
    const h = codexSetup({ codex: { steer: vi.fn(() => steerCall) } });
    await h.context.journalRouteTextToSession(h.session, 'also check the tests', { causes: userCause });
    expect(h.replies).toEqual([steer.STEER_NOTICE]);
    expect(h.session._codexSteerPending).toBeTruthy();
    // A message the user typed while the steer was in flight queues behind it.
    await h.context.journalRouteTextToSession(h.session, 'and the docs', { causes: userCause });
    expect(h.session.queuedMessages).toHaveLength(1);
    finish(pending);
    await settle();
    expect(h.session._codexSteerPending).toBe(false);
    expect(h.session._codexUncertainSteer).toBe(uncertain);
    expect(h.session.queuedMessages.map((e) => e[0].text)).toEqual(['also check the tests', 'and the docs']);
    expect(h.session.queueNotifications).toHaveLength(2);
    expect(h.session.queueNotifications[0].plain).toBe('📨 Queued (2): also check the tests');
    expect(h.session.queueNotifications[1].plain).toBe('📨 Queued (1): and the docs');
    expect(h.session.queueNotifications.every((n) => n.id)).toBe(true);
    expect(h.queueRelease.noteQueued).toHaveBeenCalledTimes(2);
    expect(h.context.journalPublishNotice).toHaveBeenCalledWith('convo', notice);
    expect(h.context.commitDispatchedUserTurn).not.toHaveBeenCalled();
    expect(h.session.codex.steer).toHaveBeenCalledTimes(1);
  });

  function heldSteer(h) {
    const pending = {};
    h.session.codex.steer = vi.fn(() => new Promise((resolve, reject) => Object.assign(pending, { resolve, reject })));
    return pending;
  }

  it('holds input typed after the turn ended until a pending steer settles, then sends in order', async () => {
    const h = codexSetup();
    const pending = heldSteer(h);
    await h.context.journalRouteTextToSession(h.session, 'first', { causes: userCause });
    // The turn ends while Codex has not answered the steer yet.
    h.session.busy = false;
    h.session.codex.busy = false;
    await h.context.journalRouteTextToSession(h.session, 'second', { causes: userCause });
    expect(h.context.sendTextToSession).not.toHaveBeenCalled();
    expect(h.session.queuedMessages.map((e) => e[0].text)).toEqual(['second']);
    // A Send tap cannot push it past the pending steer either.
    const batch = h.session.queuedMessages;
    h.session.queuedMessages = null;
    expect(h.context.flushQueue(h.session, batch, { convoId: 'convo', entries: [] })).toBe(false);
    expect(h.session.queuedMessages.map((e) => e[0].text)).toEqual(['second']);
    expect(h.context.flushPendingSessionQueue).not.toHaveBeenCalled();
    pending.resolve(false);
    await settle();
    expect(h.session.queuedMessages.map((e) => e[0].text)).toEqual(['first', 'second']);
    expect(h.context.journalPublishNotice).toHaveBeenCalledWith('convo', 'Codex could not steer the turn before it ended. Your messages go out as the next turn.');
    expect(h.context.flushPendingSessionQueue).toHaveBeenCalledTimes(1);
  });

  it('a steer refused after the turn ended flushes only once its card is published', async () => {
    const h = codexSetup();
    const pending = heldSteer(h);
    let publishCard;
    h.session.sendButtonMessage = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { publishCard = resolve; }))
      .mockImplementation(async () => '$card2');
    expect(h.context.trySteerEntry(h.session, userEntry('first'))).toBe(true);
    h.session.busy = false;
    h.session.codex.busy = false;
    pending.resolve(false);
    await settle();
    expect(h.session.sendButtonMessage).toHaveBeenCalledTimes(1);
    expect(h.context.flushPendingSessionQueue).not.toHaveBeenCalled();
    // Input stays held while the card is on its way.
    expect(h.session._codexSteerPending).toBeTruthy();
    await h.context.journalRouteTextToSession(h.session, 'second', { causes: userCause });
    expect(h.context.sendTextToSession).not.toHaveBeenCalled();
    publishCard('$card');
    await settle();
    expect(h.session._codexSteerPending).toBe(false);
    expect(h.session.queueNotifications[0].eventId).toBe('$card');
    expect(h.context.flushPendingSessionQueue).toHaveBeenCalledTimes(1);
    expect(h.session.queuedMessages.map((e) => e[0].text)).toEqual(['first', 'second']);
  });

  it.each([
    ['refused', (p) => p.resolve(false)],
    ['unconfirmed', (p) => p.reject(new Error('closed'))],
    ['never answered', () => {}],
  ])('a stop while a steer is pending reports the message as possibly undelivered once (%s)', async (_label, finish) => {
    const h = codexSetup();
    const pending = heldSteer(h);
    expect(h.context.trySteerEntry(h.session, userEntry())).toBe(true);
    h.context.killSession(h.session, 'SIGTERM');
    finish(pending);
    await settle();
    const undelivered = h.context.journalPublishNotice.mock.calls.filter(([, text]) => /may not have been delivered/.test(text));
    expect(undelivered).toEqual([['convo', '⚠️ Your message sent into the running turn may not have been delivered: the session ended before Codex confirmed it.']]);
  });

  it('a session that dies without killSession still reports a refused pending steer', async () => {
    const h = codexSetup();
    const pending = heldSteer(h);
    expect(h.context.trySteerEntry(h.session, userEntry())).toBe(true);
    h.session.alive = false;
    pending.resolve(false);
    await settle();
    expect(h.context.journalPublishNotice).toHaveBeenCalledWith('convo', '⚠️ Your message sent into the running turn may not have been delivered: the session ended before Codex confirmed it.');
  });

  it.each([
    ['refused', (h, p) => p.resolve(false)],
    ['cut off by a restart', (h) => h.context.killSession(h.session, 'SIGTERM', { preserveQueue: true })],
  ])('a steer %s goes back behind a /compact queued meanwhile, which still runs alone', async (_label, finish) => {
    const h = codexSetup();
    const pending = heldSteer(h);
    expect(h.context.trySteerEntry(h.session, userEntry('first'))).toBe(true);
    h.session.queuedMessages = [userEntry('/compact')];
    h.session.queueNotifications = ['compact-card'];
    finish(h, pending);
    await settle();
    expect(h.session.queuedMessages.map((e) => e[0].text)).toEqual(['/compact', 'first']);
    expect(compactBatchSize(h.session.queuedMessages)).toBe(1);
    expect(h.session.queueNotifications).toHaveLength(2);
    expect(h.session.queueNotifications[0]).toBe('compact-card');
    expect(h.session.queueNotifications[1].plain).toContain('first');
  });

  it('a restart mid-steer keeps the message queued, with a card, for the replacement', () => {
    const h = codexSetup({ codex: { steer: vi.fn(() => new Promise(() => {})) } });
    expect(h.context.trySteerEntry(h.session, userEntry())).toBe(true);
    h.context.killSession(h.session, 'SIGTERM', { preserveQueue: true });
    expect(h.session.queuedMessages.map((e) => e[0].text)).toEqual(['also check the tests']);
    expect(h.session.queueNotifications).toHaveLength(1);
    expect(h.session.queueNotifications[0].id).toBeTruthy();
    expect(h.session._codexUncertainSteer).toBe(true);
    expect(h.context.journalPublishNotice).toHaveBeenCalledWith('convo', 'Restart interrupted a message sent into the running turn before Codex confirmed it. It is retained but held; check the response before resending.');
  });
});

describe('item replies into a running Codex turn', () => {
  const itemReply = [{ kind: 'item_reply', ref: 'item:7@x', at: 1 }];
  const source = { item_id: 'it_1', comment_id: 'cm_1' };
  const entry = (text, cause) => Object.assign(markJournalOrigin([{ type: 'text', text }]), { cause });
  const reply = (text = 'Yes, ship it') => Object.assign(entry(text, itemReply), { steerSource: source });
  const waitingReminder = () => markBridgeOrigin(entry('reminder text', [{ kind: 'reminder', ref: 'r', at: 1 }]));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  function itemSetup(steerFn, { codex = {}, chatSteer = false, itemSteer = true } = {}) {
    const h = setup({
      chatSteer, itemSteer,
      session: { agent: 'codex', proc: null, codex: {
        transport: 'app-server', alive: true, busy: true, turnId: 'turn-1',
        operation: { kind: 'turn', cancelled: false }, guestActive: false, steer: steerFn, ...codex,
      } },
    });
    h.queueRelease = { noteQueued: vi.fn() };
    h.context.journalInputConsumer.queueRelease = h.queueRelease;
    h.session.sendButtonMessage = vi.fn(async () => '$card');
    h.context.notifyQueuedMessage = vi.fn(realNotifyQueuedMessage);
    h.context.QUEUE_EDIT_HOLD_MS = 30_000;
    return h;
  }

  it('steers an item reply with the chat switch off, then tells the journal Codex has it', async () => {
    const steerFn = vi.fn(async () => true);
    const h = itemSetup(steerFn);
    expect(h.context.trySteerEntry(h.session, reply())).toBe(true);
    expect(steerFn).toHaveBeenCalledWith([{ type: 'text', text: 'Yes, ship it' }]);
    expect(h.context.journalPublisher.itemTaken).not.toHaveBeenCalled();
    await settle();
    expect(h.context.journalPublisher.itemTaken).toHaveBeenCalledExactlyOnceWith('convo', 'it_1', 'cm_1');
    expect(h.session.queuedMessages).toBeNull();
    expect(h.session.currentTurn.causes.map(c => c.kind)).toContain('item_reply');
  });

  it('does not steer a reply that must start its own turn into a turn a room message started', () => {
    const steerFn = vi.fn(async () => true);
    const h = itemSetup(steerFn);
    h.session.currentTurn = { causes: [{ kind: 'room_message', ref: 'room:r@5', at: 1 }], startedAt: 1 };
    expect(h.context.trySteerEntry(h.session, markOwnTurn(reply()))).toBe(false);
    expect(steerFn).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toBeNull();
    // Without the mark the same reply goes in.
    expect(h.context.trySteerEntry(h.session, reply())).toBe(true);
  });

  it('queues a refused reply with its own card, ahead of what the bridge had waiting', async () => {
    const h = itemSetup(vi.fn(async () => false));
    const waiting = waitingReminder();
    h.session.queuedMessages = [waiting];
    h.session.queueNotifications = ['waiting-card'];
    const mine = reply();
    expect(h.context.trySteerEntry(h.session, mine, { preview: '📌 #7 Ship it?', fullText: 'Yes, ship it', source, editMode: 'resend' })).toBe(true);
    await settle();
    expect(h.session.queuedMessages).toEqual([mine, waiting]);
    expect(h.session.queueNotifications).toHaveLength(2);
    expect(h.session.queueNotifications[0].plain).toContain('📌 #7 Ship it?');
    expect(h.session.queueNotifications[1]).toBe('waiting-card');
    expect(h.context.journalPublisher.itemTaken).not.toHaveBeenCalled();
  });

  it('leaves the cards of entries still waiting alone when Codex takes the reply', async () => {
    const h = itemSetup(vi.fn(async () => true));
    const waiting = waitingReminder();
    h.session.queuedMessages = [waiting];
    h.session.queueNotifications = ['waiting-card'];
    expect(h.context.trySteerEntry(h.session, reply())).toBe(true);
    await settle();
    expect(h.session.queuedMessages).toEqual([waiting]);
    expect(h.session.queueNotifications).toEqual(['waiting-card']);
  });

  it('keeps each kind behind its own switch', () => {
    const steerFn = vi.fn(async () => true);
    const itemsOnly = itemSetup(steerFn);
    expect(itemsOnly.context.trySteerEntry(itemsOnly.session, entry('typed', userCause))).toBe(false);
    const chatOnly = itemSetup(steerFn, { chatSteer: true, itemSteer: false });
    expect(chatOnly.context.trySteerEntry(chatOnly.session, reply())).toBe(false);
    expect(steerFn).not.toHaveBeenCalled();
  });

  it('queues on the legacy exec backend, which cannot take input mid-turn', () => {
    const interrupt = vi.fn();
    const h = itemSetup(vi.fn(), { codex: { transport: 'exec', interrupt } });
    expect(h.context.trySteerEntry(h.session, reply())).toBe(false);
    expect(interrupt).not.toHaveBeenCalled();
  });
});

describe('a message refused because a permission dialog waits on its card', () => {
  const NOTICE = 'Answer the permission card first.';

  function refused(overrides = {}) {
    const turn = { causes: [{ kind: 'user' }] };
    const h = setup({
      session: {
        proc: null, iv: { alive: true, sendText: vi.fn() }, currentTurn: turn, sendCallback: vi.fn(), ...overrides,
      },
    });
    h.context.permissionDialogHidden = vi.fn(() => true);
    h.context.permissionDialogNotice = vi.fn(() => NOTICE);
    h.context.sendTextToSession = (session, text, opts) => h.context.sendToSession(session, [{ type: 'text', text }], opts);
    return { ...h, turn };
  }

  function expectTurnKept({ session, context, turn }) {
    expect(session.busy).toBe(true);
    expect(session.currentTurn).toBe(turn);
    expect(context.inflightMarker.noteTurnEnd).not.toHaveBeenCalled();
    expect(context.journalSessionState).not.toHaveBeenCalled();
    expect(context.journalActivity).not.toHaveBeenCalled();
  }

  it('leaves the running turn busy, with its in-flight marker', () => {
    const h = refused();
    expect(h.context.sendToSession(h.session, [{ type: 'text', text: 'hello' }], { causes: [{ kind: 'user' }] })).toBe(false);
    expect(h.session.iv.sendText).not.toHaveBeenCalled();
    expect(h.session.sendCallback).toHaveBeenCalledWith(expect.stringContaining(NOTICE));
    expectTurnKept(h);
  });

  it('does so for a slash command that goes straight to the screen mid-turn', async () => {
    const h = refused();
    h.context.isIvSlashPassthrough = (text) => text === '/usage';
    await h.context.journalRouteTextToSession(h.session, '/usage');
    expect(h.session.iv.sendText).not.toHaveBeenCalled();
    expect(h.session.sendCallback).toHaveBeenCalledWith(expect.stringContaining(NOTICE));
    expectTurnKept(h);
    // The turn is still running, so the next plain message waits in the queue.
    await h.context.journalRouteTextToSession(h.session, 'and then this');
    expect(h.session.queuedMessages).toHaveLength(1);
  });

  it('starts no turn on an idle session', () => {
    const h = refused({ busy: false, currentTurn: null });
    expect(h.context.sendToSession(h.session, [{ type: 'text', text: 'hello' }])).toBe(false);
    expect(h.session.busy).toBe(false);
    expect(h.session.currentTurn).toBe(null);
    expect(h.context.inflightMarker.noteTurnStart).not.toHaveBeenCalled();
  });
});

describe('a message refused before it is sent', () => {
  const text = (value) => [{ type: 'text', text: value }];
  const appServer = { proc: null, agent: 'codex', codex: { transport: 'app-server' } };
  const cases = [
    ['a photo in interactive mode', { proc: null, iv: { alive: true, sendText: vi.fn() } }, [{ type: 'image' }], /non-text attachment/],
    ['a message while Codex sign-in waits', { ...appServer, _codexLoginId: 'login' }, text('hello'), /Complete Codex sign-in/],
    ['a Codex /compact with instructions', appServer, text('/compact keep the plan'), /does not accept custom instructions/],
    ['empty Codex input', appServer, text(''), /needs a text prompt/],
  ];
  function refuse(overrides, blocks) {
    const h = setup({ session: { sendCallback: vi.fn(), ...overrides } });
    h.context.codexInput = (input) => input.filter((block) => block.text);
    expect(h.context.sendToSession(h.session, blocks)).toBe(false);
    return h;
  }

  it.each(cases)('%s keeps the marker of a background job on an idle session', (_, overrides, blocks, notice) => {
    const h = refuse({ ...overrides, busy: false, currentTurn: null }, blocks);
    expect(h.session.sendCallback).toHaveBeenCalledWith(expect.stringMatching(notice));
    expect(h.context.inflightMarker.noteTurnEnd).not.toHaveBeenCalled();
    expect(h.context.inflightMarker.noteTurnStart).not.toHaveBeenCalled();
    expect(h.session.busy).toBe(false);
    expect(h.session.currentTurn).toBe(null);
  });

  it.each(cases)('%s leaves a running turn as it is', (_, overrides, blocks) => {
    const turn = { causes: [{ kind: 'user' }] };
    const h = refuse({ ...overrides, currentTurn: turn }, blocks);
    expect(h.session.busy).toBe(true);
    expect(h.session.currentTurn).toBe(turn);
    expect(h.context.inflightMarker.noteTurnEnd).not.toHaveBeenCalled();
  });
});

describe('a steered message behind a long step', () => {
  const entry = () => Object.assign([{ type: 'text', text: 'are you there?' }], { cause: userCause });
  const sent = (h) => h.stdinWrite.mock.calls.map(([line]) => JSON.parse(line)).filter((l) => l.type === 'control_request');
  const steered = () => {
    vi.useFakeTimers();
    const h = setup();
    h.context.setTimeout = setTimeout;
    expect(h.context.trySteerEntry(h.session, entry())).toBe(true);
    return h;
  };

  it('asks the CLI to move the step to the background after 20 s', async () => {
    const h = steered();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent(h).map((l) => l.request.subtype)).toEqual(['background_tasks']);
  });

  it('takes the answer without treating it as an interrupt receipt', async () => {
    const h = steered();
    const ack = vi.fn();
    await vi.advanceTimersByTimeAsync(20_000);
    h.session.pendingInterrupt = { requestId: 'interrupt-1', ack };
    const log = vi.fn();
    h.context.console.warn = log;
    const answer = { type: 'control_response', response: { subtype: 'error', request_id: sent(h)[0].request_id, error: 'Unsupported' } };
    h.context.handleClaudeEvent(h.session, answer);
    expect(ack).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('asks nothing once an interrupt is sent', async () => {
    const h = steered();
    h.context.sendPrintInterrupt = () => ({ requestId: 'i', cancel() {}, ack() {} });
    expect(vi.getTimerCount()).toBe(1);
    await h.context.printModeInterrupt(h.session, async () => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent(h)).toEqual([]);
  });
});

describe('memory writes after the user replies mid-turn', () => {
  const routine = { kind: 'routine', ref: 'routine:nightly@x', at: 1 };
  const reply = () => Object.assign([{ type: 'text', text: 'always do it that way' }], { cause: userCause });
  const kinds = (causes) => causes.map((c) => c.kind);
  const WHOLE = ['routine', 'user_message'];
  const running = (extra = {}) => {
    const h = setup({ session: { currentTurn: { causes: [routine], startedAt: 1 }, ...extra } });
    expect(h.context.trySteerEntry(h.session, reply())).toBe(true);
    return h;
  };

  it('counts the reply once the CLI says it started, not when it is written', () => {
    const h = running();
    expect(kinds(causesForMemoryWrite(h.session))).toEqual(WHOLE);
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    expect(kinds(causesForMemoryWrite(h.session))).toEqual(WHOLE);
    h.context.handleClaudeEvent(h.session, lifecycle('started'));
    expect(causesForMemoryWrite(h.session)).toEqual(userCause);
    expect(kinds(causesForAsk(h.session))).toEqual(WHOLE);
  });

  it('does not count it on completed alone, which can come after other input was read', () => {
    const h = running();
    h.context.handleClaudeEvent(h.session, lifecycle('completed'));
    expect(kinds(causesForMemoryWrite(h.session))).toEqual(WHOLE);
  });

  it.each([
    ['completes with no started', (h) => h.context.handleClaudeEvent(h.session, lifecycle('completed', 'steer-uuid-2'))],
    ['opens a held turn by inference', (h) => {
      h.context.handleClaudeEvent(h.session, lifecycle('queued', 'steer-uuid-2'));
      h.context.handleClaudeEvent(h.session, result());
      h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    }],
  ])('forgets it when a room message written before it was read %s', (_name, run) => {
    const h = running();
    h.context.sendToSession(h.session, [{ type: 'text', text: 'peer says' }],
      { skipJournalMirror: true, causes: [{ kind: 'room_message', ref: 'room:r@1', at: 2 }] });
    h.context.handleClaudeEvent(h.session, lifecycle('started'));
    expect(causesForMemoryWrite(h.session)).toEqual(userCause);
    run(h);
    expect(kinds(causesForMemoryWrite(h.session))).toEqual([...WHOLE, 'room_message']);
  });

  it('forgets it when a bridge message with no cause goes into the turn', () => {
    const h = running();
    h.context.handleClaudeEvent(h.session, lifecycle('started'));
    expect(causesForMemoryWrite(h.session)).toEqual(userCause);
    h.context.sendToSession(h.session, [{ type: 'text', text: 'notice' }], { skipJournalMirror: true });
    expect(kinds(causesForMemoryWrite(h.session))).toEqual(WHOLE);
    // completed arrives at the turn's end and must not bring it back.
    h.context.handleClaudeEvent(h.session, lifecycle('completed'));
    expect(kinds(causesForMemoryWrite(h.session))).toEqual(WHOLE);
  });

  it('forgets it when words from a room go into the turn, even if read after them', () => {
    const h = running();
    h.context.handleClaudeEvent(h.session, lifecycle('started'));
    expect(causesForMemoryWrite(h.session)).toEqual(userCause);
    h.context.sendToSession(h.session, [{ type: 'text', text: 'peer says' }],
      { skipJournalMirror: true, causes: [{ kind: 'room_message', ref: 'room:r@1', at: 2 }] });
    h.context.handleClaudeEvent(h.session, lifecycle('started', 'steer-uuid-2'));
    expect(kinds(causesForMemoryWrite(h.session))).toEqual([...WHOLE, 'room_message']);
  });

  it('holds across a reply that runs as a turn of its own', () => {
    const h = running();
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.context.handleClaudeEvent(h.session, result());
    expect(h.session.busy).toBe(true);
    expect(kinds(causesForMemoryWrite(h.session))).toEqual(WHOLE);
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    h.context.handleClaudeEvent(h.session, lifecycle('started'));
    expect(causesForMemoryWrite(h.session)).toEqual(userCause);
    h.context.handleClaudeEvent(h.session, result());
    expect(causesForMemoryWrite(h.session)).toBeNull();
  });

  it('does not count a message only inferred to have started', () => {
    const h = running();
    h.context.handleClaudeEvent(h.session, lifecycle('queued'));
    h.context.handleClaudeEvent(h.session, result());
    h.context.handleClaudeEvent(h.session, { type: 'system', subtype: 'init' });
    expect(kinds(causesForMemoryWrite(h.session))).toEqual(WHOLE);
  });
});
