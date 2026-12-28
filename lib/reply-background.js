// A reply must not wait behind a long step. A message steered into a running
// print-mode Claude turn (lib/claude-steer.js) is read at the next tool-result
// boundary, so a long Bash command or foreground subagent holds it back for as
// long as it runs. If the CLI has not reported it `started` after a while, the
// bridge asks it to move the running work to the background (the same as
// Ctrl+B): the tool call returns at once, the CLI reads the message, and the
// command keeps running and reports back later.
//
// The CLI advertises no capability for this request, so it is not gated on
// one: a CLI that does not know it answers with an error control_response,
// which switches the request off for that process. With no tool running the
// request does nothing, and the bridge has no complete record of the calls in
// flight, so it sends without looking.
//
// One timer per session. Each steered message gets its own delay from when it
// was written, and is looked at again after another delay while still unread
// (a tool may have started since), up to REPLY_BACKGROUND_MAX_SENDS requests.
import { randomUUID } from 'node:crypto';

export const DEFAULT_REPLY_BACKGROUND_AFTER_MS = 20_000;
export const REPLY_BACKGROUND_MAX_SENDS = 3;
const MAX_AFTER_MS = 3_600_000;
const OFF_VALUES = new Set(['0', 'false', 'off']);

// MATRON_REPLY_BACKGROUND_AFTER_MS: 0/false/off disables (returns 0); unset,
// invalid or out of range is the default.
export function replyBackgroundAfterMs(env = {}) {
  const raw = String(env.MATRON_REPLY_BACKGROUND_AFTER_MS ?? '').trim().toLowerCase();
  if (OFF_VALUES.has(raw)) return 0;
  const ms = Number(raw);
  return raw && Number.isFinite(ms) && ms > 0 && ms <= MAX_AFTER_MS ? ms : DEFAULT_REPLY_BACKGROUND_AFTER_MS;
}

// Steered messages the CLI has not read that may still get a request.
function waiting(session) {
  const steered = session?._steered;
  if (!(steered instanceof Map)) return [];
  return [...steered.values()].filter((e) => (e.state === 'written' || e.state === 'queued')
    && e.background && e.background.sends < REPLY_BACKGROUND_MAX_SENDS);
}

export function cancelReplyBackground(session) {
  const timer = session?._replyBackground;
  if (!timer) return;
  timer.clearTimer(timer.handle);
  session._replyBackground = null;
}

// Called wherever steered messages stop waiting: the timer goes with the last.
export function settleReplyBackground(session) {
  if (session?._replyBackground && !waiting(session).length) cancelReplyBackground(session);
}

function writable(stdin) {
  return !!stdin && typeof stdin.write === 'function'
    && !stdin.destroyed && !stdin.writableEnded && stdin.writable !== false;
}

function send(session, log) {
  const requestId = randomUUID();
  const line = JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'background_tasks' } }) + '\n';
  // Request id -> the process it went to. An answer can come after the turn
  // has ended, so only a replaced process clears its own.
  const requests = (session._replyBackgroundRequests ||= new Map());
  for (const [id, proc] of requests) if (proc !== session.proc) requests.delete(id);
  requests.set(requestId, session.proc);
  const failed = (error) => {
    requests.delete(requestId);
    log?.(`[steer] could not ask for the running step to move to the background, room ${session.roomId}: ${error?.message || error}`);
  };
  try {
    session.proc.stdin.write(line, (error) => { if (error) failed(error); });
  } catch (error) {
    failed(error);
  }
}

function fire(session, opts) {
  const { afterMs, now, log } = opts;
  session._replyBackground = null;
  // Nothing to hurry along: the turn or the process is gone, or being stopped.
  if (!session.alive || session._autoStopped || !session.busy || session.iv || session.codex
    || session.agent === 'codex' || session.pendingInterrupt) return;
  const at = now();
  // A message written to an earlier process is not this one's to hurry.
  const due = waiting(session).filter((e) => e.background.proc === session.proc && e.background.dueAt <= at);
  if (due.length) {
    // Between the turns of a steer hold no step is running; look again later.
    const canSend = !session._steerHold && writable(session.proc?.stdin);
    if (canSend) send(session, log);
    for (const entry of due) {
      entry.background.dueAt = at + afterMs;
      if (canSend) entry.background.sends += 1;
    }
  }
  schedule(session, opts);
}

function schedule(session, opts) {
  cancelReplyBackground(session);
  const due = waiting(session).filter((e) => e.background.proc === session.proc).map((e) => e.background.dueAt);
  if (!due.length) return;
  const handle = opts.setTimer(() => {
    try { fire(session, opts); } catch (error) { opts.log?.(`[steer] background request failed, room ${session.roomId}: ${error?.message || error}`); }
  }, Math.max(0, Math.min(...due) - opts.now()));
  handle?.unref?.();
  session._replyBackground = { handle, clearTimer: opts.clearTimer };
}

// Call after a steered message has been written. Never throws.
export function armReplyBackground(session, {
  afterMs = DEFAULT_REPLY_BACKGROUND_AFTER_MS, log = null,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  try {
    if (!(afterMs > 0) || !(session?._steered instanceof Map) || session.iv || session.codex || session.agent === 'codex') return;
    // This process already refused the request.
    if (session._replyBackgroundRefused && session._replyBackgroundRefused === session.proc) return;
    for (const entry of session._steered.values()) {
      entry.background ||= { proc: session.proc, dueAt: (entry.at ?? now()) + afterMs, sends: 0 };
    }
    schedule(session, { afterMs, log, now, setTimer, clearTimer });
  } catch (error) {
    log?.(`[steer] could not arm the background request, room ${session?.roomId}: ${error?.message || error}`);
  }
}

// The CLI's answer to a request sent here. True when the event was one.
export function noteReplyBackgroundResponse(session, event, { log = null } = {}) {
  if (event?.type !== 'control_response') return false;
  const requestId = event.response?.request_id ?? event.request_id;
  const proc = session?._replyBackgroundRequests?.get(requestId);
  if (!proc) return false;
  session._replyBackgroundRequests.delete(requestId);
  // An answer from a process since replaced says nothing about this one.
  if (event.response?.subtype === 'success' || proc !== session.proc) return true;
  if (session._replyBackgroundRefused !== session.proc) {
    session._replyBackgroundRefused = session.proc;
    log?.(`[steer] this Claude version cannot move a running step to the background, room ${session.roomId}: ${event.response?.error ?? 'refused'}`);
  }
  cancelReplyBackground(session);
  return true;
}
