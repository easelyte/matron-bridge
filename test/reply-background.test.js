import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as steer from '../lib/claude-steer.js';
import {
  armReplyBackground, cancelReplyBackground, noteReplyBackgroundResponse, replyBackgroundAfterMs,
} from '../lib/reply-background.js';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => vi.useRealTimers());

function setup(overrides = {}) {
  const lines = [];
  const write = vi.fn((line) => { lines.push(JSON.parse(line)); });
  const session = {
    agent: 'claude', alive: true, busy: true, roomId: 'room',
    proc: { stdin: { write, writable: true } }, ...overrides,
  };
  const log = vi.fn();
  const steerOne = (uuid) => {
    steer.noteSteerWritten(session, uuid, {});
    armReplyBackground(session, { log });
  };
  const answer = (subtype = 'success', request = lines.at(-1)) => noteReplyBackgroundResponse(session,
    { type: 'control_response', response: { subtype, request_id: request.request_id, error: 'Unsupported' } }, { log });
  return { session, lines, write, log, steerOne, answer };
}
const lifecycle = (session, state, uuid = 'a') => steer.applySteerLifecycle(session,
  { type: 'command_lifecycle', command_uuid: uuid, state });
const tick = (ms) => vi.advanceTimersByTimeAsync(ms);

describe('MATRON_REPLY_BACKGROUND_AFTER_MS', () => {
  it('defaults to 20 s, takes a number and can be turned off', () => {
    const of = (v) => replyBackgroundAfterMs({ MATRON_REPLY_BACKGROUND_AFTER_MS: v });
    expect(replyBackgroundAfterMs({})).toBe(20_000);
    expect(of('5000')).toBe(5000);
    for (const off of ['0', 'false', 'OFF']) expect(of(off)).toBe(0);
    for (const bad of ['', 'soon', '-1', '99999999999']) expect(of(bad)).toBe(20_000);
  });
});

describe('moving a long step aside for a steered message', () => {
  it('asks once the message has waited 20 s unread', async () => {
    const h = setup();
    h.steerOne('a');
    await tick(19_999);
    expect(h.lines).toEqual([]);
    await tick(1);
    expect(h.lines).toEqual([{ type: 'control_request', request_id: expect.any(String), request: { subtype: 'background_tasks' } }]);
  });

  it('does nothing when the message is read in time, and drops the timer', async () => {
    const h = setup();
    h.steerOne('a');
    lifecycle(h.session, 'queued');
    expect(vi.getTimerCount()).toBe(1);
    lifecycle(h.session, 'started');
    expect(vi.getTimerCount()).toBe(0);
    await tick(60_000);
    expect(h.lines).toEqual([]);
  });

  it('measures from the oldest unread message and gives a later one its own delay', async () => {
    const h = setup();
    h.steerOne('a');
    await tick(15_000);
    h.steerOne('b');
    expect(vi.getTimerCount()).toBe(1);
    await tick(5_000);
    expect(h.lines).toHaveLength(1);
    lifecycle(h.session, 'started', 'a');
    await tick(14_999);
    expect(h.lines).toHaveLength(1);
    await tick(1);
    expect(h.lines).toHaveLength(2);
  });

  it('asks at most three times for one message', async () => {
    const h = setup();
    h.steerOne('a');
    await tick(200_000);
    expect(h.lines).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits out a steer hold without using up a request', async () => {
    const h = setup();
    h.steerOne('a');
    h.session._steerHold = { timer: null };
    await tick(20_000);
    expect(h.lines).toEqual([]);
    h.session._steerHold = null;
    await tick(20_000);
    expect(h.lines).toHaveLength(1);
  });

  it.each([
    ['the session went idle', (s) => { s.busy = false; }],
    ['the process died', (s) => { s.alive = false; }],
    ['the idle reaper took it', (s) => { s._autoStopped = true; }],
    ['an interrupt is pending', (s) => { s.pendingInterrupt = {}; }],
    ['the process was replaced', (s) => { s.proc = { stdin: { write: s.proc.stdin.write, writable: true } }; }],
    ['stdin is closed', (s) => { s.proc.stdin.writable = false; }],
  ])('sends nothing when %s', async (_name, change) => {
    const h = setup();
    h.steerOne('a');
    expect(vi.getTimerCount()).toBe(1);
    change(h.session);
    await tick(20_000);
    expect(h.write).not.toHaveBeenCalled();
  });

  it.each([['interactive', { iv: {} }], ['Codex', { agent: 'codex' }], ['Codex adapter', { codex: {} }]])(
    'never arms for a %s session', (_name, overrides) => {
      const h = setup(overrides);
      h.steerOne('a');
      expect(vi.getTimerCount()).toBe(0);
    });

  it('stays off with a delay of 0', () => {
    const h = setup();
    steer.noteSteerWritten(h.session, 'a', {});
    armReplyBackground(h.session, { afterMs: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['reset (exit, kill, turn end)', (s) => steer.resetClaudeSteer(s)],
    ['the unstarted messages being taken back', (s) => steer.takeUnstartedSteers(s)],
    ['a failed write', (s) => steer.takeFailedSteer(s, 'a')],
    ['a cancellation', (s) => lifecycle(s, 'cancelled')],
    ['the held turn opening', (s) => { s._steerHold = {}; steer.noteSteerTurnOpened(s); }],
  ])('clears the timer on %s', (_name, clear) => {
    const h = setup();
    h.steerOne('a');
    expect(vi.getTimerCount()).toBe(1);
    clear(h.session);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('logs a refusal once and does not ask that process again', async () => {
    const h = setup();
    h.steerOne('a');
    await tick(20_000);
    expect(h.answer('error')).toBe(true);
    h.steerOne('b');
    await tick(100_000);
    expect(h.lines).toHaveLength(1);
    expect(h.log).toHaveBeenCalledTimes(1);
    // A replacement process may be a newer CLI.
    steer.resetClaudeSteer(h.session);
    h.session.proc = { stdin: { write: h.write, writable: true } };
    h.steerOne('c');
    await tick(20_000);
    expect(h.lines).toHaveLength(2);
  });

  it('claims only the answers to its own requests', async () => {
    const h = setup();
    h.steerOne('a');
    await tick(20_000);
    expect(noteReplyBackgroundResponse(h.session, { type: 'control_response', response: { subtype: 'success', request_id: 'other' } })).toBe(false);
    expect(h.answer('success')).toBe(true);
    expect(h.log).not.toHaveBeenCalled();
    cancelReplyBackground(h.session);
  });

  it('never throws when the write fails', async () => {
    const h = setup();
    h.write.mockImplementation(() => { throw new Error('EPIPE'); });
    h.steerOne('a');
    await tick(20_000);
    expect(h.log).toHaveBeenCalledWith(expect.stringContaining('EPIPE'));
    expect(h.session._replyBackgroundRequests.size).toBe(0);
  });

  it('still hears a refusal that comes after the turn has ended', async () => {
    const h = setup();
    h.steerOne('a');
    await tick(20_000);
    steer.resetClaudeSteer(h.session);
    expect(h.answer('error')).toBe(true);
    h.steerOne('b');
    await tick(100_000);
    expect(h.lines).toHaveLength(1);
  });

  it('does not take the refusal of a replaced process for the new one, and keeps none of its requests', async () => {
    const h = setup();
    h.steerOne('a');
    await tick(20_000);
    const [old] = h.lines;
    steer.resetClaudeSteer(h.session);
    h.session.proc = { stdin: { write: h.write, writable: true } };
    h.answer('error', old);
    expect(h.log).not.toHaveBeenCalled();
    h.steerOne('b');
    await tick(20_000);
    expect(h.lines).toHaveLength(2);
    expect(h.session._replyBackgroundRequests.size).toBe(1);
  });
});
