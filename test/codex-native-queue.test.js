import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { attachQueuedCleanup, runQueuedCleanup, markJournalOrigin, planQueueFlush, tagSentNote, agentBlocks } from '../lib/queue-flush.js';
import { hasQueuedCompact, isCompactEntry } from '../lib/compact-priority.js';
import { CodexPromptQueue } from '../lib/codex-prompts.js';
import { queueCauses, joinHeldTurn, tagCauses, mergeIntoTurn, ownTurnMustWait } from '../lib/turn-cause.js';
const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function sourceOf(name) {
  const start = source.indexOf(`function ${name}(`);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}
const settle = () => new Promise(resolve => setImmediate(resolve));
function setup() {
  let ack;
  const session = { agent: 'codex', alive: true, busy: true, roomId: 'room', queuedMessages: [], queueNotifications: [], codex: { transport: 'app-server', steer: vi.fn(() => new Promise(resolve => { ack = resolve; })), interrupt: vi.fn() } };
  const context = vm.createContext({ plain: () => undefined, chatWork: { begun: () => {} }, AGENT_CODEX: 'codex', claudeSteerEligible: () => false, hasQueuedCompact, isCompactEntry, markJournalOrigin, planQueueFlush, tagSentNote, agentBlocks, runQueuedCleanup, queueCauses, joinHeldTurn, tagCauses, mergeIntoTurn, ownTurnMustWait, console,
    sessions: new Map([['room', session]]), pendingMediaMirror: () => [], journalMirrorUserMedia: vi.fn(),
    commitDispatchedUserTurn: vi.fn(), journalPublishUserItem: vi.fn(), finalizeSentQueue: vi.fn(),
    journalPublishNotice: vi.fn(), journalConvoIdFor: () => 'convo', dispatchDeferredCommand: vi.fn(), flushPendingSessionQueue: vi.fn(), maybeFlushRoomDelivery: vi.fn(),
    sendToSession: vi.fn(() => true), recordUserAnswer: vi.fn(),
  });
  vm.runInContext(['restoreQueuedBatch', 'flushQueue', 'notifyUnconfirmedSteer', 'submitCodexAsyncAnswer', 'dispatchMergedFlush', 'journalRoutePromptReply'].map(sourceOf).join('\n'), context);
  const batch = [[{ type: 'text', text: 'Also check the test' }]];
  const snapshot = { convoId: 'convo', entries: [{ itemId: 'msg-1' }] };
  return { session, context, batch, snapshot, ack: value => ack(value), flush: () => context.flushQueue(session, batch, snapshot) };
}
describe('bridge send-now steering', () => {
  it('sends timing on a native steer and commits only the original words', async () => {
    const h = setup();
    tagSentNote(h.batch[0], 'private time');
    h.flush();
    expect(h.session.codex.steer.mock.calls[0][0][0].text).toBe('Also check the test\nprivate time');
    h.ack(true);
    await settle();
    expect(h.context.commitDispatchedUserTurn.mock.calls[0][1]).toBe('Also check the test');
  });

  it.each([true, false])('settles file ownership after replacement with acknowledged=%s', async acknowledged => {
    const h = setup();
    const cleanup = vi.fn();
    attachQueuedCleanup(h.batch[0], cleanup);
    h.flush();
    h.context.sessions.set('room', { alive: true });
    h.ack(acknowledged);
    await settle();
    expect(cleanup).toHaveBeenCalledTimes(acknowledged ? 0 : 1);
  });

  it('retains messages for a parked restart without attempting native steering', () => {
    const h = setup(); h.session._deferredCommandText = '!restart --browser';
    expect(h.flush()).toBe(false);
    expect(h.session.queuedMessages).toEqual(h.batch);
    expect(h.session.codex.steer).not.toHaveBeenCalled();
    expect(h.context.finalizeSentQueue).not.toHaveBeenCalled();
  });
  it('does not interrupt or retire queued cards until Codex acknowledges input', async () => {
    const h = setup(); expect(h.flush()).toBe('deferred');
    expect(h.session.codex.interrupt).not.toHaveBeenCalled(); expect(h.context.finalizeSentQueue).not.toHaveBeenCalled();
    h.ack(true); await settle();
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledTimes(1);
    expect(h.context.finalizeSentQueue).toHaveBeenCalledWith('convo', h.snapshot.entries);
    expect(h.session.busy).toBe(true); expect(h.session._codexSteerPending).toBe(false);
  });
  it('retains definitely rejected messages for turn end', async () => {
    const h = setup(); h.flush(); h.ack(false); await settle();
    expect(h.session.queuedMessages).toEqual(h.batch); expect(h.context.finalizeSentQueue).not.toHaveBeenCalled();
    expect(h.session._codexUncertainSteer).toBe(false);
  });
  it('holds unconfirmed messages even if the turn finishes before acknowledgement', async () => {
    const h = setup(); h.flush(); h.session.busy = false; h.session.codex.steerUncertain = true;
    h.ack(false); await settle();
    expect(h.session.queuedMessages).toEqual(h.batch); expect(h.session._codexUncertainSteer).toBe(true);
    expect(h.context.flushPendingSessionQueue).not.toHaveBeenCalled(); expect(h.context.commitDispatchedUserTurn).not.toHaveBeenCalled();
  });
  it('ignores an acknowledgement from a replaced session', async () => {
    const h = setup(); h.flush(); h.context.sessions.set('room', { alive: true }); h.ack(true); await settle();
    expect(h.context.finalizeSentQueue).not.toHaveBeenCalled(); expect(h.context.commitDispatchedUserTurn).not.toHaveBeenCalled();
  });
});

describe('asynchronous question answer delivery', () => {
  it('keeps each typed reply time with its answer through a retry, outside history and the queue preview', async () => {
    const h = setup();
    const queue = new CodexPromptQueue({
      publish: () => true,
      submitAsync: (...args) => h.context.submitCodexAsyncAnswer(h.session, ...args),
    });
    queue.addAsync('question', [{ title: 'What?' }, { title: 'Where?' }, { title: 'When?', options: ['Now'] }]);
    queue.answer({ text: 'draft', note: 'first time' });
    queue.answer({ text: 'here', note: 'second time' });
    queue.answer({ choice: queue.active.options[0].value });
    const body = 'What?\ndraft\n\nWhere?\nhere\n\nWhen?\nNow';
    const input = 'What?\ndraft\nfirst time\n\nWhere?\nhere\nsecond time\n\nWhen?\nNow';
    expect(h.session.codex.steer.mock.calls[0][0][0].text).toBe(input);
    h.ack(false);
    await settle();
    expect(h.session.queuedMessages).toEqual([[{ type: 'text', text: body }]]);
    h.context.flushQueue(h.session, h.session.queuedMessages, h.snapshot);
    expect(h.session.codex.steer.mock.calls[1][0][0].text).toBe(input);
    h.ack(true);
    await settle();
    expect(h.context.commitDispatchedUserTurn.mock.calls[0][1]).toBe(body);
  });

  function question(h) {
    h.session.codexPrompts = new CodexPromptQueue({ publish: () => true,
      submitAsync: (text, causes) => h.context.submitCodexAsyncAnswer(h.session, text, causes) });
    h.session.codexPrompts.addAsync('question', [{ title: 'Which feature?', options: ['Models', 'Tokens'] }]);
    return (causes = null) => h.context.journalRoutePromptReply(h.session, { choice: h.session.codexPrompts.active.options[1].value }, { causes });
  }
  const reply = [{ kind: 'user_message', ref: 'convo:77', at: 1 }];
  it('an answer after the turn ended starts its turn with the user\'s reply as its cause', () => {
    const h = setup(); h.session.busy = false;
    expect(question(h)(reply)).toBe('Tokens');
    expect(h.context.sendToSession).toHaveBeenCalledWith(h.session, [{ type: 'text', text: 'Which feature?\nTokens' }], { skipJournalMirror: true, causes: reply, queuedEntries: [[{ type: 'text', text: 'Which feature?\nTokens' }]] });
  });
  it('a tapped answer carries its private time to the agent', () => {
    const h = setup(); h.session.busy = false;
    const submitAsync = vi.fn(() => true);
    h.session.codexPrompts = new CodexPromptQueue({ publish: () => true, submitAsync });
    h.session.codexPrompts.addAsync('question', [{ title: 'Which feature?', options: ['Models', 'Tokens'] }]);
    const choice = h.session.codexPrompts.active.options[1].value;
    expect(h.context.journalRoutePromptReply(h.session, { choice }, { note: 'private time' })).toBe('Tokens');
    expect(submitAsync).toHaveBeenCalledWith('Which feature?\nTokens', null, 'private time');
  });
  it('an answer steered into the running turn adds the user\'s reply to its causes', () => {
    const h = setup(); h.session.currentTurn = { causes: [{ kind: 'other', at: 0 }], startedAt: 0 };
    expect(question(h)(reply)).toBe('Tokens');
    expect(h.session.currentTurn.causes.map(c => c.ref)).toEqual([undefined, 'convo:77']);
  });
  it('steers a selected answer without releasing unrelated queued messages or duplicating history', async () => {
    const h = setup(); h.session.queuedMessages = h.batch;
    const notification = { id: 'unrelated' }; h.session.queueNotifications = [notification];
    expect(question(h)()).toBe('Tokens');
    expect(h.session.codex.steer).toHaveBeenCalledWith([{ type: 'text', text: 'Which feature?\nTokens' }]);
    expect(h.context.recordUserAnswer).not.toHaveBeenCalled();
    expect(h.context.commitDispatchedUserTurn).not.toHaveBeenCalled();
    h.ack(true); await settle();
    expect(h.context.commitDispatchedUserTurn).toHaveBeenCalledExactlyOnceWith(h.session, 'Which feature?\nTokens', null);
    expect(h.context.journalPublishUserItem).not.toHaveBeenCalled();
    expect(h.context.finalizeSentQueue).toHaveBeenCalledWith('convo', []);
    expect(h.session.queuedMessages).toBe(h.batch);
    expect(h.session.queueNotifications).toEqual([notification]);
  });
  it('delivers an answer without a journal cause after the assistant finishes', () => {
    const h = setup(); h.session.busy = false;
    expect(question(h)()).toBe('Tokens');
    expect(h.session.codex.steer).not.toHaveBeenCalled();
    const blocks = [{ type: 'text', text: 'Which feature?\nTokens' }];
    expect(h.context.sendToSession).toHaveBeenCalledWith(h.session, blocks, {
      skipJournalMirror: true, causes: [expect.objectContaining({ kind: 'other' })], queuedEntries: [blocks],
    });
    expect(h.context.recordUserAnswer).not.toHaveBeenCalled();
  });
  it('retains rejected answers and keeps queue notification positions aligned', async () => {
    const h = setup(); h.session.queuedMessages = h.batch;
    const notification = { id: 'unrelated' }; h.session.queueNotifications = [notification];
    question(h)(); h.ack(false); await settle();
    expect(h.session.queuedMessages).toEqual([[{ type: 'text', text: 'Which feature?\nTokens' }], ...h.batch]);
    expect(h.session.queueNotifications).toEqual([{}, notification]);
    expect(h.context.recordUserAnswer).not.toHaveBeenCalled();
    expect(h.context.commitDispatchedUserTurn).not.toHaveBeenCalled();
  });
  it('holds new answers without retrying uncertain prior messages', () => {
    const h = setup(); h.session._codexUncertainSteer = true; h.session.queuedMessages = [...h.batch];
    h.session.queueNotifications = [{ id: 'unconfirmed' }];
    expect(question(h)()).toBe('Tokens');
    expect(h.session.codex.steer).not.toHaveBeenCalled();
    expect(h.session._codexUncertainSteer).toBe(true);
    expect(h.session.queuedMessages).toEqual([...h.batch, [{ type: 'text', text: 'Which feature?\nTokens' }]]);
    expect(h.session.queueNotifications).toEqual([{ id: 'unconfirmed' }, {}]);
  });
  it('retains an answer for the replacement when a restart is parked', () => {
    const h = setup(); h.session._deferredCommandText = '!restart --browser';
    expect(question(h)()).toBe('Tokens');
    expect(h.session.codex.steer).not.toHaveBeenCalled();
    expect(h.session.queuedMessages).toEqual([[{ type: 'text', text: 'Which feature?\nTokens' }]]);
    expect(h.session.queueNotifications).toEqual([{}]);
  });
});
