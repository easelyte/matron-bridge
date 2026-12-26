// Automatic carry-on (spec 2026-09-29 coordinator session control §4,
// decision D): a Claude session that stalled on a usage limit carries
// itself on when the meter resets, and one whose model turned out to be
// unavailable is moved to the default model once and carried on. Pure
// helpers; index.js owns the timers, the persisted `_autoResume` slot and
// the delivery (resume if needed, /compact when the gauge is high, then
// the text as a turn).
export const AUTO_RESUME_TEXT = '[auto-continue after usage limit reset] The usage limit that stopped you has reset. Carry on with what you were doing.';
export const BAD_MODEL_RECOVERY_TEXT = '[auto-continue after model recovery] The model this session was on is no longer available here, so the bridge switched it to the default model. Carry on with what you were doing.';
export const FABLE_SWITCH_TEXT = '[auto-continue after model switch] You stopped on the Fable weekly usage limit and it does not reset for a while, so the bridge switched this session to Opus. Carry on with what you were doing.';
export const COMPACT_BEFORE_RESUME_PCT = 80;
// Late is fine, early is not: the meter's reset can lag its own timestamp.
export const RESUME_GRACE_MS = 30_000;
// A fresh stall whose reset time is already past means the meters have not
// caught up: retry in a while, a bounded number of times.
export const RESUME_RETRY_MS = 5 * 60_000;
export const RESUME_MAX_RETRIES = 3;

// A switch waiting for its retry (to Opus, or off a model that is unavailable)
// sits in the slot in front of the carry-on it displaced, kept as `prior`.
const isSwitchRetry = (slot) => slot?.kind === 'fable_switch' || slot?.kind === 'bad_model';

// The carry-on a slot holds.
export function carryOnOf(slot) {
  return (isSwitchRetry(slot) ? slot.prior : slot) || null;
}

// What to send once a switch went through. A Coordinator's message it
// displaced is still the one to send, and stays the Coordinator's, with the
// journal's record of it. Otherwise the bridge's own `text`.
export function carryOnAfterSwitch(displaced, text) {
  if (displaced?.source !== 'coordinator' || !displaced.text) return { text };
  return { text: displaced.text, source: displaced.source, ...(displaced.carryOnId ? { carryOnId: displaced.carryOnId } : {}) };
}

// The slot for a Coordinator's after_limit_reset carry-on (`plan`, from
// lib/session-control.js). A switch waiting for its retry keeps its place:
// the message goes with the switch, or waits for the reset without it.
export function armFromCoordinator({ at, text, carryOnId }, existing = null) {
  const slot = { at, text, kind: 'usage_limit', source: 'coordinator', ...(carryOnId ? { carryOnId } : {}) };
  return isSwitchRetry(existing) ? { ...existing, prior: slot } : slot;
}

// What to arm from a fresh stall, or null when nothing can be scheduled.
// `armed` is the slot already on the session (a Coordinator's
// after_limit_reset message wins over the default text; a slot armed for
// the same stall is left alone; behind a waiting switch it is the
// carry-on that switch displaced, and the new stall decides on a switch again).
// A reset time already in the past would fire at once, stall again and
// loop: the meters have not caught up (the bridge forces a refresh at the
// stall and re-arms when the real reset lands). Instead arm a bounded retry
// RESUME_RETRY_MS out, at most RESUME_MAX_RETRIES times per stall.
// `priorRetries` is the count the session remembers across fire/stall
// cycles (a fired slot is gone by the time the next stall arms), so the
// bound holds across them and not just within one slot.
export function armFromStall(stall, armed = null, now = Date.now(), priorRetries = 0) {
  if (!stall || stall.kind !== 'usage_limit' || typeof stall.resets_at !== 'string') return armed || null;
  const at = Date.parse(stall.resets_at);
  if (!Number.isFinite(at)) return armed || null;
  const existing = carryOnOf(armed);
  const text = existing?.source === 'coordinator' && existing.text ? existing.text : AUTO_RESUME_TEXT;
  // A Coordinator's slot keeps the journal's record of its carry-on, which
  // the turn it fires names (lib/turn-cause.js carryOnCause).
  const source = existing?.source
    ? { source: existing.source, ...(typeof existing.carryOnId === 'string' ? { carryOnId: existing.carryOnId } : {}) }
    : {};
  if (at <= now) {
    const retry = Math.max(existing?.retry || 0, priorRetries) + 1;
    if (retry > RESUME_MAX_RETRIES) return armed || null;
    return { at: new Date(now + RESUME_RETRY_MS).toISOString(), kind: 'usage_limit', text, retry, ...source };
  }
  if (existing && existing.kind === 'usage_limit' && existing.at === stall.resets_at) return existing;
  return { at: stall.resets_at, kind: 'usage_limit', text, ...source };
}

// Due when the reset time plus the grace window has passed.
export function autoResumeDue(slot, now = Date.now()) {
  if (!slot || typeof slot.at !== 'string') return false;
  const at = Date.parse(slot.at);
  return Number.isFinite(at) && now >= at + RESUME_GRACE_MS;
}

// Whether to queue a /compact ahead of the carry-on: the last gauge at or
// above COMPACT_BEFORE_RESUME_PCT of the window.
export function shouldCompactBefore(contextTokens, contextWindow) {
  if (!Number.isFinite(contextTokens) || !Number.isFinite(contextWindow) || contextWindow <= 0) return false;
  return (contextTokens / contextWindow) * 100 >= COMPACT_BEFORE_RESUME_PCT;
}

// Persisted-session records (values of ~/.claude-matrix-sessions.json, a
// historical file name) whose slot is due and that have no live session —
// the sweep resumes those.
export function dueResumes(records, now = Date.now()) {
  const out = [];
  for (const [roomId, rec] of Object.entries(records || {})) {
    if (!rec || !rec._autoResume) continue;
    if (autoResumeDue(rec._autoResume, now)) out.push({ roomId, convoId: rec.journalConvoId || rec.sessionId || null, slot: rec._autoResume });
  }
  return out;
}

// Drop a persisted record's slot when its session turned out not to be
// resumable (its worktree was removed, say). The resume attempt has already
// said why in the conversation; with the slot left armed the sweep would try,
// and say it, again every minute. Mutates `records`; true when there is
// something to save. A slot armed since (a different `at`) is left alone.
export function dropResumeSlot(records, roomId, slot) {
  const rec = records?.[roomId];
  if (!rec || !rec._autoResume || rec._autoResume.at !== slot?.at) return false;
  rec._autoResume = null;
  return true;
}
