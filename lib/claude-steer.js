// Mid-turn steering for print-mode Claude sessions (and, through
// canSteerCodex, Codex app-server sessions, which steer natively).
//
// A print-mode claude process reads stream-json from a long-lived stdin. A
// user message written while a turn is running is NOT an interrupt: the CLI
// keeps it until the next tool-result boundary and the model sees it in the
// same turn. If the turn ends before another boundary, the CLI emits the
// turn's `result`, then opens a fresh turn (system/init ... result) for the
// steered message on its own.
//
// When the stdin line carries a top-level `uuid`, the CLI reports progress on
// it as `command_lifecycle` events (state queued -> started -> completed).
// That is what lets the bridge tell the two cases apart at `result` time:
//   - entry already `started`: the message was folded into this turn, so the
//     turn really is over;
//   - entry still `written`/`queued`: the CLI is about to run another turn for
//     it, so the bridge must keep the session busy instead of flushing its
//     queue on top of that turn.
//
// This module holds the pure decision and the per-session bookkeeping; the
// index.js glue (the stdin write, the result-handler hold, the turn-end path
// a backstop falls back to) stays thin and injects what it needs.

import { classifyBusyMagicWord } from './command-dispatch.js';
import { isBridgeOrigin } from './queue-flush.js';
import { plain } from './plain-copy.js';
import { hasQueuedCompact } from './compact-priority.js';
import { isEditHeld } from './queue-edit-hold.js';
import { cancelReplyBackground, settleReplyBackground } from './reply-background.js';

// How long a held session waits after `result` for the CLI to start the
// steered message's own turn. Live probes show `started` within milliseconds
// of the previous result; this only bounds a CLI that never runs it, so a
// session can never stay busy on a message nothing will answer.
export const STEER_HOLD_BACKSTOP_MS = 20_000;

// Posted in place of the "Queued" card when a message went straight into the
// running turn. Shared by print-mode Claude and Codex app-server sessions, so
// it names neither agent.
export const STEER_NOTICE = plain('steerSent') ?? '↪ Sent into the running turn (the agent sees it once the current step finishes).';

// Posted when a turn ended on a question or a plan while a steered message was
// still waiting in the CLI: the CLI runs that message next, so the card is
// dropped rather than left answerable into a running turn.
export const STEER_PROMPT_SUPERSEDED_NOTICE = 'Your message reached Claude after it asked, so it will answer your message first.';

const OFF_VALUES = new Set(['0', 'false', 'off']);

const ON_VALUES = new Set(['1', 'true', 'on']);

// Steering of messages typed in a conversation is on only when
// MATRON_CLAUDE_QUEUE_IN_MATRON is explicitly turned off (0/false/off). Unset,
// or any other value, keeps typed messages queued in Matron.
export function claudeSteerEnabled(env = {}) {
  const raw = env.MATRON_CLAUDE_QUEUE_IN_MATRON;
  if (raw === undefined || raw === null) return false;
  return OFF_VALUES.has(String(raw).trim().toLowerCase());
}

// Replies and one-tap answers on tracker items are a separate case: the user
// writes them from an item, usually away from the conversation, so there is
// no queued card in front of them to tap Send on. They go into the running
// turn by default; MATRON_CLAUDE_QUEUE_ITEM_REPLIES=1 (or true/on) queues them
// in Matron like typed messages. This switch does not depend on the one
// above: each covers its own kind of message.
export function claudeItemSteerEnabled(env = {}) {
  const raw = env.MATRON_CLAUDE_QUEUE_ITEM_REPLIES;
  if (raw === undefined || raw === null) return true;
  return !ON_VALUES.has(String(raw).trim().toLowerCase());
}

// A queued entry is the user's own words when every cause on it is the user's
// message, or a typed reply or one-tap answer on a tracker item. Reminders,
// carry-ons, room messages, other agents' comments and the like (and an entry
// with no cause at all) are not: they go through the queue as before.
const CHAT_CAUSE_KINDS = ['user_message'];
const ITEM_CAUSE_KINDS = ['item_reply', 'item_tap'];
const USER_CAUSE_KINDS = new Set([...CHAT_CAUSE_KINDS, ...ITEM_CAUSE_KINDS]);

// The cause kinds that may steer, given which of the two switches is on.
export function steerCauseKinds({ chat = false, items = false } = {}) {
  return new Set([...(chat ? CHAT_CAUSE_KINDS : []), ...(items ? ITEM_CAUSE_KINDS : [])]);
}

// 'user' when every entry carries only causes in `kinds` (by default every
// user cause), else null.
export function steerOriginFromCauses(entries, kinds = USER_CAUSE_KINDS) {
  if (!Array.isArray(entries) || !entries.length) return null;
  for (const entry of entries) {
    const causes = entry?.cause;
    if (!Array.isArray(causes) || !causes.length) return null;
    if (!causes.every((c) => USER_CAUSE_KINDS.has(c?.kind) && kinds.has(c?.kind))) return null;
  }
  return 'user';
}

// The text a steer is judged by. A media entry (image, file, voice note) is
// judged by its first text block, the user's caption, and may have none.
export function steerableEntryText(entry) {
  if (Array.isArray(entry) && entry.queuedMedia && entry.length) {
    const first = entry.find((b) => b?.type === 'text' && typeof b.text === 'string');
    return first ? first.text : '';
  }
  if (!Array.isArray(entry) || entry.length !== 1 || entry[0]?.type !== 'text') return null;
  return typeof entry[0].text === 'string' ? entry[0].text : null;
}

function isQueuedUserText(entry, isMagicWord) {
  if (isBridgeOrigin(entry)) return false;
  const text = steerableEntryText(entry)?.trim();
  if (text === undefined || (!text && !entry.queuedMedia)) return false;
  if (text.startsWith('/') || text.startsWith('!')) return false;
  if (typeof isMagicWord === 'function' && isMagicWord(text)) return false;
  return Array.isArray(entry.cause) && entry.cause.length > 0
    && entry.cause.every(c => c?.kind === 'user_message');
}

// True when something already waiting must go before a new message. Entries
// the bridge wrote (a reminder, a room update, another agent's comment) may
// be overtaken by the user's own words: they were not typed in any order the
// user chose, and one of them would otherwise hold every later reply until
// the turn ends. A waiting /compact is never overtaken; it has its own place
// in the order. The user's own waiting messages are not either, except typed
// chat text when `passQueuedText` says that kind steers. A message open for
// editing holds everything behind it (lib/queue-edit-hold.js).
export function queueBlocksSteer(session, batch = null, { passQueuedText = false, isMagicWord = classifyBusyMagicWord } = {}) {
  const waiting = session?.queuedMessages;
  if (!Array.isArray(waiting) || !waiting.length || waiting === batch) return false;
  return hasQueuedCompact(waiting) || waiting.some((entry) => isEditHeld(entry) || !isBridgeOrigin(entry)
    && !(passQueuedText && isQueuedUserText(entry, isMagicWord)));
}

function stdinWritable(proc) {
  const stdin = proc?.stdin;
  if (!stdin || typeof stdin.write !== 'function') return false;
  if (stdin.destroyed || stdin.writableEnded || stdin.writable === false) return false;
  return true;
}

// Same rule as the quiet rule for restarts: a parked restart_notice slot is a notice
// waiting for a quiet moment, not input that must run before anything else.
function hasParkedControls(session) {
  const slots = session._deferredControls;
  if (!slots || typeof slots !== 'object') return false;
  return Object.keys(slots).some((kind) => kind !== 'restart_notice');
}

// Decide whether a message can be written into the running turn right now.
// Returns { ok: true } or { ok: false, reason }. Every "no" means the caller
// queues the message exactly as it did before steering existed.
//
// ctx:
//   enabled   - steering is on for at least one kind of message
//               (claudeSteerEnabled or claudeItemSteerEnabled)
//   batch     - the batch being steered, which can be the session's own queue
//   origin    - 'user' for the session's own user's text, including item turns
//               the caller identifies as user-authored; any other source
//               (reminder, timer, carry-on, wake, room) is rejected
//   text      - the trimmed message
//   media     - the batch carries the user's media: an empty caption is fine
//   passQueuedText - false when typed text is not steered (chat switch off), so
//               nothing may steer past a typed message waiting in the queue
//   inputHeld - another flow holds input like a running turn (e.g. an
//               /effort switch returning to print mode)
//   isMagicWord - busy-queue magic-word classifier (send/cancel/interrupt);
//               defaults to the shared one in lib/command-dispatch.js
export function canSteerClaude(session, ctx = {}) {
  const { enabled = false, origin = null, text = '', media = false, inputHeld = false, batch = null, passQueuedText = true, isMagicWord = classifyBusyMagicWord } = ctx;
  if (!enabled) return { ok: false, reason: 'disabled' };
  if (!session) return { ok: false, reason: 'no-session' };
  if (origin !== 'user') return { ok: false, reason: 'not-user-text' };
  if (session.agent === 'codex' || session.codex) return { ok: false, reason: 'codex' };
  if (session.iv) return { ok: false, reason: 'interactive' };
  if (!session.busy) return { ok: false, reason: 'idle' };
  if (!session.alive || session._autoStopped || !stdinWritable(session.proc)) {
    return { ok: false, reason: 'no-process' };
  }
  // This process already showed it emits no command_lifecycle events, so the
  // bridge could not tell a folded steer from one that runs as its own turn.
  if (session._steerLifecycleUnsupported) return { ok: false, reason: 'no-lifecycle' };
  if (inputHeld) return { ok: false, reason: 'input-held' };
  // The CLI has not opened this turn yet (init trails the prompt write). A
  // second line written now would land before the first turn even starts.
  if (session._turnInitSeen !== true) return { ok: false, reason: 'pre-init' };
  if (session.pendingInterrupt) return { ok: false, reason: 'interrupt-pending' };
  if (session._operatorCompactPending) return { ok: false, reason: 'compact-running' };
  if (session._deferredCommandText) return { ok: false, reason: 'deferred-command' };
  if (hasParkedControls(session)) return { ok: false, reason: 'deferred-control' };
  if (session._selfRestartPending) return { ok: false, reason: 'restart-pending' };
  // Foreign dispatch sets this flag for the duration of the restricted turn.
  // The turn's causes describe its inputs and can grow as new input arrives.
  if (session.foreignTurn) return { ok: false, reason: 'foreign-turn' };
  if (session.waitingForAnswer || session.pendingQuestions?.length
    || session.pendingPlan || session.pendingPlanDenialId) {
    return { ok: false, reason: 'awaiting-answer' };
  }
  // New text may pass a queue of chat text, unless chat text does not steer
  // itself (passQueuedText false): then it waits for its Send tap and anything
  // after it stays behind. It may always pass what the bridge wrote.
  if (queueBlocksSteer(session, batch, { passQueuedText, isMagicWord })) return { ok: false, reason: 'queue-not-empty' };
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed && !media) return { ok: false, reason: 'empty' };
  if (trimmed.startsWith('/') || trimmed.startsWith('!')) return { ok: false, reason: 'command' };
  if (typeof isMagicWord === 'function' && isMagicWord(trimmed)) return { ok: false, reason: 'magic-word' };
  return { ok: true };
}

// Decide whether a message can go into a running Codex app-server turn right
// now (native turn/steer). Same shape and same "no means queue it" contract as
// canSteerClaude; the Codex-specific refusals are:
//   - the exec transport: a live `codex exec` takes no input mid-turn;
//   - no open turn yet (turn/start has not returned an id), or the operation
//     is a compaction rather than a turn;
//   - a guest turn (another person's thread) or a foreign-dispatch turn;
//   - a native steer still unconfirmed (_codexSteerPending) or one whose
//     delivery is uncertain (_codexUncertainSteer): never stack a second;
//   - Codex waiting on the user: an approval, a request_user_input question
//     or an async question (codexPrompts), or a pending plan/question;
//   - an interrupt in flight, a parked command or control, a restart pending;
//   - an account command or a login in progress;
//   - a user message already queued: Codex has no steer-at-turn-open hand-off
//     like Claude's, so a later message must not overtake an earlier one.
//     Entries the bridge wrote may be overtaken (queueBlocksSteer).
// ctx: enabled, origin, text, media, batch, isMagicWord as for canSteerClaude.
export function canSteerCodex(session, ctx = {}) {
  const { enabled = false, origin = null, text = '', media = false, batch = null, isMagicWord = classifyBusyMagicWord } = ctx;
  if (!enabled) return { ok: false, reason: 'disabled' };
  if (!session) return { ok: false, reason: 'no-session' };
  if (origin !== 'user') return { ok: false, reason: 'not-user-text' };
  const codex = session.codex;
  if (session.agent !== 'codex' || !codex) return { ok: false, reason: 'not-codex' };
  if (codex.transport !== 'app-server') return { ok: false, reason: 'codex-exec' };
  if (!session.busy) return { ok: false, reason: 'idle' };
  if (!session.alive || session._autoStopped || !codex.alive) return { ok: false, reason: 'no-process' };
  if (!codex.busy || !codex.turnId) return { ok: false, reason: 'pre-turn' };
  if (codex.operation && codex.operation.kind !== 'turn') return { ok: false, reason: 'not-a-turn' };
  if (codex.guestActive) return { ok: false, reason: 'guest-turn' };
  if (session.foreignTurn) return { ok: false, reason: 'foreign-turn' };
  if (session._codexSteerPending) return { ok: false, reason: 'steer-pending' };
  if (session._codexUncertainSteer) return { ok: false, reason: 'steer-uncertain' };
  if (session._codexAccountCommandPending || session._codexLoginId) return { ok: false, reason: 'account-flow' };
  if (session._codexInterrupted || session.pendingInterrupt || codex.operation?.cancelled) {
    return { ok: false, reason: 'interrupt-pending' };
  }
  if (session._operatorCompactPending) return { ok: false, reason: 'compact-running' };
  if (session._deferredCommandText) return { ok: false, reason: 'deferred-command' };
  if (hasParkedControls(session)) return { ok: false, reason: 'deferred-control' };
  if (session._selfRestartPending) return { ok: false, reason: 'restart-pending' };
  if (session.codexPrompts?.active || session.waitingForAnswer || session.pendingQuestions?.length
    || session.pendingPlan || session.pendingPlanDenialId) {
    return { ok: false, reason: 'awaiting-answer' };
  }
  if (queueBlocksSteer(session, batch)) return { ok: false, reason: 'queue-not-empty' };
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed && !media) return { ok: false, reason: 'empty' };
  if (trimmed.startsWith('/') || trimmed.startsWith('!')) return { ok: false, reason: 'command' };
  if (typeof isMagicWord === 'function' && isMagicWord(trimmed)) return { ok: false, reason: 'magic-word' };
  return { ok: true };
}

// The stdin line for a steered message: the same user message a normal turn
// writes, plus the fields that make the CLI report command_lifecycle for it.
export function buildSteerLine(contentBlocks, uuid) {
  return JSON.stringify({
    type: 'user',
    uuid,
    session_id: '',
    parent_tool_use_id: null,
    message: { role: 'user', content: contentBlocks },
  }) + '\n';
}

// Records a steered message. `payload` keeps what the bridge needs later: the
// blocks (to queue the message again if it never reaches the CLI) and the
// history text (committed when the CLI starts it, not when it is written, so
// chat history keeps the order the model saw).
export function noteSteerWritten(session, uuid, payload = {}, now = Date.now()) {
  if (!(session._steered instanceof Map)) session._steered = new Map();
  session._steered.set(uuid, { state: 'written', at: now, ...payload });
}

const UNSTARTED = new Set(['written', 'queued']);

function markStarted(entry, onStarted) {
  if (entry.state === 'started') return;
  entry.state = 'started';
  try { onStarted?.(entry); } catch { /* a history commit must never break event handling */ }
}

// Ends a hold: the CLI has opened the steered message's turn.
export function endSteerHold(session, { clearTimer = clearTimeout } = {}) {
  const hold = session?._steerHold;
  if (!hold) return;
  if (hold.timer) clearTimer(hold.timer);
  session._steerHold = null;
}

// handleClaudeEvent's command_lifecycle case. Returns true when the event was
// a lifecycle event (handled or deliberately ignored); it is never output.
// onStarted(entry) runs once per entry, when the CLI starts it.
// onRead(entry) runs once per entry, when the CLI reports `started`: the model
// has it now. That is narrower than onStarted, which also fires where the
// start is only inferred.
// onUnclear(entry) runs instead where the CLI ran an entry without reporting
// `started` (a `completed` on its own): when it was read is unknown.
// onCancelled(entry) runs for an entry the CLI cancelled before starting it
// (an interrupt can cancel queued commands): the CLI will never run it, so
// the caller queues it again. `cancelled` is terminal: the entry leaves the
// map, so it no longer counts as pending for a hold.
export function applySteerLifecycle(session, event, {
  onStarted = null, onRead = null, onUnclear = null, onCancelled = null, clearTimer = clearTimeout,
} = {}) {
  if (!event || event.type !== 'command_lifecycle') return false;
  if (session) session._steerLifecycleSeen = true;
  const steered = session?._steered;
  const uuid = event.command_uuid;
  if (!(steered instanceof Map) || !steered.has(uuid)) return true;
  const entry = steered.get(uuid);
  const state = event.state;
  if ((state === 'started' || state === 'completed') && !entry.read) {
    entry.read = true;
    try { (state === 'started' ? onRead : onUnclear)?.(entry); } catch { /* bookkeeping must never break event handling */ }
  }
  if (state === 'queued') {
    if (entry.state === 'written') entry.state = 'queued';
  } else if (state === 'started') {
    markStarted(entry, onStarted);
  } else if (state === 'completed') {
    markStarted(entry, onStarted);
    steered.delete(uuid);
  } else if (state === 'cancelled') {
    steered.delete(uuid);
    // A started entry was already seen by the model (and is in history).
    if (UNSTARTED.has(entry.state)) {
      try { onCancelled?.(entry); } catch { /* requeue must never break event handling */ }
    }
  }
  if (state === 'started' || state === 'completed') endSteerHold(session, { clearTimer });
  settleReplyBackground(session);
  return true;
}

// system/init: the CLI opened a new turn. During a hold that turn is the
// oldest waiting steered message's (the CLI runs queued commands in order),
// even on a CLI that never reported `started` for it. Later ones stay pending
// and hold the next result in turn.
export function noteSteerTurnOpened(session, { onStarted = null, clearTimer = clearTimeout } = {}) {
  if (!session?._steerHold) return;
  const steered = session._steered;
  if (steered instanceof Map) {
    for (const entry of steered.values()) {
      if (UNSTARTED.has(entry.state)) {
        markStarted(entry, onStarted);
        break;
      }
    }
  }
  endSteerHold(session, { clearTimer });
  settleReplyBackground(session);
}

// True when a steered message has not started yet.
export function steerPendingTurn(session) {
  const steered = session?._steered;
  if (!(steered instanceof Map)) return false;
  for (const entry of steered.values()) {
    if (UNSTARTED.has(entry.state)) return true;
  }
  return false;
}

// Removes and returns the steered messages the CLI never started, oldest
// first — on process exit/kill they go back on the queue so they carry over to
// the replacement session like any queued message.
export function takeUnstartedSteers(session) {
  const steered = session?._steered;
  if (!(steered instanceof Map)) return [];
  const taken = [];
  for (const [uuid, entry] of steered) {
    if (UNSTARTED.has(entry.state)) {
      taken.push(entry);
      steered.delete(uuid);
    }
  }
  settleReplyBackground(session);
  return taken;
}

// Removes and returns one steered message if the CLI cannot have seen it (its
// stdin write failed). Null when it is gone or already acknowledged.
export function takeFailedSteer(session, uuid) {
  const steered = session?._steered;
  if (!(steered instanceof Map)) return null;
  const entry = steered.get(uuid);
  if (!entry || entry.state !== 'written') return null;
  steered.delete(uuid);
  settleReplyBackground(session);
  return entry;
}

// The result handler's hold decision. True means: the CLI will run another
// turn for a steered message, keep the session busy (the caller then opens the
// next bridge turn and arms beginSteerHold). False clears all steer state.
//
//   - a second result while a hold is still armed (no init/started since the
//     last one) stops tracking the stale entries (handed to onDropped) and
//     does not hold again;
//   - an entry the CLI reported `queued` holds;
//   - an entry with no lifecycle event at all holds only if this process has
//     emitted lifecycle events before. A process that never has is an older
//     CLI: the message is treated as delivered (history committed through
//     onStarted), steering is switched off for the process, and nothing holds,
//     so a folded steer on such a CLI never costs a backstop stall.
export function decideSteerHold(session, { onStarted = null, onDropped = null, clearTimer = clearTimeout } = {}) {
  if (!session) return false;
  if (session._steerHold) {
    endSteerHold(session, { clearTimer });
    const dropped = takeUnstartedSteers(session);
    if (dropped.length) {
      try { onDropped?.(dropped); } catch { /* settling must never break the result path */ }
    }
  }
  const steered = session._steered;
  let queued = false;
  let written = false;
  if (steered instanceof Map) {
    for (const entry of steered.values()) {
      if (entry.state === 'queued') queued = true;
      else if (entry.state === 'written') written = true;
    }
  }
  if (queued || (written && session._steerLifecycleSeen)) return true;
  if (written) {
    session._steerLifecycleUnsupported = true;
    for (const entry of steered.values()) {
      if (entry.state === 'written') markStarted(entry, onStarted);
    }
  }
  resetClaudeSteer(session, { clearTimer });
  return false;
}

// Arms the hold. onBackstop(dropped) runs only if nothing started within
// backstopMs; the stale entries stop being tracked first (and are handed to
// onBackstop to settle) so the caller's turn-end path does not hold again.
export function beginSteerHold(session, {
  onBackstop, backstopMs = STEER_HOLD_BACKSTOP_MS, setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  endSteerHold(session, { clearTimer });
  const hold = { timer: null };
  hold.timer = setTimer(() => {
    if (session._steerHold !== hold) return;
    session._steerHold = null;
    const dropped = takeUnstartedSteers(session);
    onBackstop?.(dropped);
  }, backstopMs);
  hold.timer?.unref?.();
  session._steerHold = hold;
  return hold;
}

// Clears every trace of steering on a session: process exit/kill/respawn,
// /stop, and any path that force-clears busy.
export function resetClaudeSteer(session, { clearTimer = clearTimeout } = {}) {
  if (!session) return;
  endSteerHold(session, { clearTimer });
  cancelReplyBackground(session);
  session._steered = null;
}
